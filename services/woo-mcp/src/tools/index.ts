/**
 * The five tools the brief requires, plus nothing else.
 *
 * They are modelled on WooCommerce's own canonical abilities (the seven added
 * in WooCommerce 10.9: products-query, product-create, orders-query,
 * order-update-status, and so on) rather than being thin REST wrappers. That
 * means business operations with strict schemas, accurate annotations, opt-in
 * line items, and no-op rejection. WooCommerce's own design note puts it as
 * "REST-shaped wrappers are not domain abilities".
 *
 * Conventions used throughout:
 *  - `additionalProperties: false` via zod's default strictness on objects, so
 *    a hallucinated field is a loud validation error rather than silent drift.
 *  - structuredContent is always an OBJECT, never a bare array. A bare array is
 *    legal in the 2026 spec but 2025-era clients behind the gateway reject it.
 *  - A text block carrying the same JSON accompanies every structured result,
 *    because the spec says servers SHOULD provide it and some clients only read
 *    the text.
 *  - WooCommerce validation failures come back as `isError: true` results with
 *    actionable text, not protocol errors, so the model can correct itself.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { WooClient } from '../woo/client.js';
import { WooError } from '../woo/client.js';
import type { Config } from '../config.js';
import { log } from '../log.js';
import {
  resolvePeriod,
  toWooDateParam,
  parseUserDate,
  toLocalDisplay,
  type Period,
} from '../woo/time.js';

/** Order statuses we consider "real" orders. */
const REAL_ORDER_STATUSES = [
  'pending',
  'processing',
  'on-hold',
  'completed',
  'cancelled',
  'refunded',
  'failed',
] as const;

const SETTABLE_STATUSES = [
  'pending',
  'processing',
  'on-hold',
  'completed',
  'cancelled',
  'refunded',
  'failed',
] as const;

interface WooProduct {
  id: number;
  name: string;
  sku: string;
  status: string;
  regular_price: string;
  price: string;
  stock_status: string;
  permalink: string;
  date_created_gmt: string;
}

interface WooOrderLineItem {
  name: string;
  quantity: number;
  total: string;
  sku?: string;
}

interface WooOrder {
  id: number;
  number: string;
  status: string;
  currency: string;
  total: string;
  date_created: string;
  date_created_gmt: string;
  payment_method_title: string;
  billing: { first_name?: string; last_name?: string; email?: string; phone?: string; city?: string };
  line_items: WooOrderLineItem[];
}

/** Mask an email as a***@example.com. */
function maskEmail(email: string | undefined): string | undefined {
  if (!email) return email;
  const [user, domain] = email.split('@');
  if (!domain) return '[redacted]';
  const head = user.slice(0, 1);
  return `${head}${'*'.repeat(Math.max(2, user.length - 1))}@${domain}`;
}

function maskPhone(phone: string | undefined): string | undefined {
  if (!phone) return phone;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return '[redacted]';
  return `${'*'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}

/** Wrap a handler so Woo failures become readable isError results. */
async function guarded<T>(
  label: string,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  const started = Date.now();
  try {
    const value = await fn();
    log.info('tool ok', { tool: label, ms: Date.now() - started });
    return { ok: true, value };
  } catch (err) {
    const ms = Date.now() - started;
    if (err instanceof WooError) {
      log.warn('tool failed', { tool: label, ms, status: err.status, code: err.wooCode });
      return { ok: false, message: `${label} failed: ${err.message}` };
    }
    const msg = err instanceof Error ? err.message : String(err);
    log.error('tool threw', { tool: label, ms, err: msg });
    return { ok: false, message: `${label} failed: ${msg}` };
  }
}

/** Build the standard dual-representation result. */
function result(payload: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true as const,
  };
}

export function registerTools(server: McpServer, woo: WooClient, cfg: Config): void {
  // ------------------------------------------------------------ list_products
  server.registerTool(
    'list_products',
    {
      title: 'List products',
      description:
        'List products in the WooCommerce store, newest first. Supports a text search, ' +
        'an exact SKU lookup, and status filtering. Returns prices as decimal strings in ' +
        "the store's currency.",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        search: z.string().max(200).optional().describe('Free-text search over product names'),
        sku: z.string().max(100).optional().describe('Exact SKU match'),
        status: z
          .enum(['any', 'publish', 'draft', 'pending', 'private'])
          .default('any')
          .describe('Product publication status'),
        per_page: z.number().int().min(1).max(50).default(20),
        page: z.number().int().min(1).default(1),
      }),
      outputSchema: z.object({
        products: z.array(
          z.object({
            id: z.number(),
            name: z.string(),
            sku: z.string(),
            status: z.string(),
            regular_price: z.string(),
            stock_status: z.string(),
            permalink: z.string(),
          }),
        ),
        total: z.number(),
        page: z.number(),
        total_pages: z.number(),
        currency: z.string(),
      }),
    },
    async (args) => {
      const r = await guarded('list_products', async () => {
        const info = await woo.getStoreInfo();
        const page = await woo.getPage<WooProduct>('/wp-json/wc/v3/products', {
          search: args.search,
          sku: args.sku,
          status: args.status === 'any' ? undefined : args.status,
          per_page: args.per_page,
          page: args.page,
          orderby: 'date',
          order: 'desc',
        });
        const currency = await woo
          .get<{ value?: string }>('/wp-json/wc/v3/settings/general/woocommerce_currency')
          .then((s) => s.value ?? 'INR')
          .catch(() => 'INR');
        return { page, info, currency };
      });
      if (!r.ok) return errorResult(r.message);
      const { page, currency } = r.value;
      return result({
        products: page.items.map((p) => ({
          id: p.id,
          name: p.name,
          sku: p.sku,
          status: p.status,
          regular_price: p.regular_price,
          stock_status: p.stock_status,
          permalink: p.permalink,
        })),
        total: page.total,
        page: args.page,
        total_pages: page.totalPages,
        currency,
      });
    },
  );

  // ----------------------------------------------------------- create_product
  server.registerTool(
    'create_product',
    {
      title: 'Create product',
      description:
        'Create a simple product. It is published immediately and appears on the storefront. ' +
        'Price is the regular price in the store currency; send it as a decimal number or string ' +
        'such as 499 or "499.00".',
      // Creating is consequential but not destructive: it adds, never removes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({
        name: z.string().min(1).max(200).describe('Product name shown on the storefront'),
        price: z
          .union([z.number().nonnegative(), z.string().regex(/^\d+(\.\d{1,2})?$/)])
          .describe('Regular price, e.g. 499 or "499.00"'),
        description: z.string().max(5000).optional(),
        short_description: z.string().max(1000).optional(),
        sku: z.string().max(100).optional(),
        stock_quantity: z.number().int().min(0).optional(),
        status: z.enum(['publish', 'draft']).default('publish'),
      }),
      outputSchema: z.object({
        id: z.number(),
        name: z.string(),
        regular_price: z.string(),
        status: z.string(),
        permalink: z.string(),
        message: z.string(),
      }),
    },
    async (args) => {
      const r = await guarded('create_product', async () => {
        // WooCommerce wants regular_price as a STRING. And we never write
        // `price`: it is read-only in the REST schema, and writing the price
        // post-meta directly is the classic "price trap" where the editor shows
        // one number while checkout charges another.
        const body: Record<string, unknown> = {
          name: args.name,
          type: 'simple',
          regular_price: String(args.price),
          status: args.status,
        };
        if (args.description !== undefined) body.description = args.description;
        if (args.short_description !== undefined) body.short_description = args.short_description;
        if (args.sku !== undefined) body.sku = args.sku;
        if (args.stock_quantity !== undefined) {
          body.manage_stock = true;
          body.stock_quantity = args.stock_quantity;
        }
        return woo.post<WooProduct>('/wp-json/wc/v3/products', body);
      });
      if (!r.ok) return errorResult(r.message);
      const p = r.value;
      return result({
        id: p.id,
        name: p.name,
        regular_price: p.regular_price,
        status: p.status,
        permalink: p.permalink,
        message:
          p.status === 'publish'
            ? `Created and published "${p.name}". It is live on the storefront now.`
            : `Created "${p.name}" as a draft; it is not visible on the storefront.`,
      });
    },
  );

  // -------------------------------------------------------------- list_orders
  server.registerTool(
    'list_orders',
    {
      title: 'List orders',
      description:
        'List orders within a date range. Use `period` for relative ranges like today or ' +
        'last_7_days; the window is computed in the store\'s own timezone, not UTC. Line items ' +
        'are omitted unless you ask for them. Results are paginated and the response says ' +
        'whether anything was truncated.',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        period: z
          .enum(['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month'])
          .optional()
          .describe('Relative range, evaluated in the store timezone. Ignored if date_from is given.'),
        date_from: z.string().max(40).optional().describe('YYYY-MM-DD or ISO instant (inclusive)'),
        date_to: z.string().max(40).optional().describe('YYYY-MM-DD or ISO instant (exclusive)'),
        status: z
          .array(z.enum(REAL_ORDER_STATUSES))
          .optional()
          .describe('Statuses to include. Defaults to all real statuses, excluding abandoned checkout drafts.'),
        include_line_items: z.boolean().default(false),
        per_page: z.number().int().min(1).max(100).default(100),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            id: z.number(),
            number: z.string(),
            status: z.string(),
            total: z.string(),
            currency: z.string(),
            payment_method: z.string(),
            customer: z.string(),
            placed_at_local: z.string(),
            placed_at_utc: z.string(),
            line_items: z
              .array(z.object({ name: z.string(), quantity: z.number(), total: z.string() }))
              .optional(),
          }),
        ),
        count: z.number(),
        total_matching: z.number(),
        revenue: z.string(),
        currency: z.string(),
        store_timezone: z.string(),
        window: z.object({ description: z.string(), from_utc: z.string(), to_utc: z.string() }),
        truncated: z.boolean(),
      }),
    },
    async (args) => {
      const r = await guarded('list_orders', async () => {
        const info = await woo.getStoreInfo();
        const tz = info.timezone;

        let fromUtc: Date;
        let toUtc: Date;
        let description: string;

        if (args.date_from) {
          fromUtc = parseUserDate(args.date_from, tz, false);
          toUtc = args.date_to
            ? parseUserDate(args.date_to, tz, true)
            : new Date(Date.now() + 60_000);
          description = `${args.date_from} to ${args.date_to ?? 'now'} (${tz})`;
        } else {
          const w = resolvePeriod((args.period ?? 'today') as Period, tz);
          fromUtc = w.startUtc;
          toUtc = w.endUtc;
          description = w.description;
        }

        // Explicit statuses, never `any`. The block checkout creates
        // `checkout-draft` orders when a shopper merely reaches checkout, and
        // `any` would count those abandoned carts as real orders.
        const statuses = (args.status ?? REAL_ORDER_STATUSES).join(',');

        const list = await woo.listAll<WooOrder>(
          '/wp-json/wc/v3/orders',
          {
            // dates_are_gmt makes `after`/`before` mean UTC. Without it
            // WooCommerce reads them as site-local, which silently shifts the
            // window by the store's offset.
            after: toWooDateParam(fromUtc),
            before: toWooDateParam(toUtc),
            dates_are_gmt: 'true',
            status: statuses,
            orderby: 'date',
            order: 'desc',
          },
          args.per_page,
        );
        return { list, tz, fromUtc, toUtc, description };
      });
      if (!r.ok) return errorResult(r.message);

      const { list, tz, fromUtc, toUtc, description } = r.value;
      const currency = list.items[0]?.currency ?? 'INR';
      const revenue = list.items.reduce((sum, o) => sum + Number(o.total || 0), 0);

      return result({
        orders: list.items.map((o) => ({
          id: o.id,
          number: o.number,
          status: o.status,
          total: o.total,
          currency: o.currency,
          payment_method: o.payment_method_title,
          customer: `${o.billing?.first_name ?? ''} ${o.billing?.last_name ?? ''}`.trim() || 'Guest',
          placed_at_local: toLocalDisplay(new Date(o.date_created_gmt + 'Z'), tz),
          placed_at_utc: o.date_created_gmt,
          ...(args.include_line_items
            ? {
                line_items: (o.line_items ?? []).map((li) => ({
                  name: li.name,
                  quantity: li.quantity,
                  total: li.total,
                })),
              }
            : {}),
        })),
        count: list.items.length,
        total_matching: list.total,
        revenue: revenue.toFixed(2),
        currency,
        store_timezone: tz,
        window: {
          description,
          from_utc: fromUtc.toISOString(),
          to_utc: toUtc.toISOString(),
        },
        truncated: list.truncated,
      });
    },
  );

  // ---------------------------------------------------------------- get_order
  server.registerTool(
    'get_order',
    {
      title: 'Get order',
      description:
        'Fetch one order by id, including its line items. Customer email and phone are masked ' +
        'unless the caller is an admin.',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        order_id: z.number().int().positive(),
      }),
      outputSchema: z.object({
        id: z.number(),
        number: z.string(),
        status: z.string(),
        total: z.string(),
        currency: z.string(),
        payment_method: z.string(),
        placed_at_local: z.string(),
        placed_at_utc: z.string(),
        customer: z.object({
          name: z.string(),
          email: z.string().optional(),
          phone: z.string().optional(),
          city: z.string().optional(),
          pii_masked: z.boolean(),
        }),
        line_items: z.array(
          z.object({ name: z.string(), sku: z.string().optional(), quantity: z.number(), total: z.string() }),
        ),
        store_timezone: z.string(),
      }),
    },
    async (args, ctx) => {
      const r = await guarded('get_order', async () => {
        const info = await woo.getStoreInfo();
        const order = await woo.get<WooOrder>(`/wp-json/wc/v3/orders/${args.order_id}`);
        return { order, tz: info.timezone };
      });
      if (!r.ok) return errorResult(r.message);
      const { order, tz } = r.value;

      // The gateway forwards the caller's role; absent that we assume the
      // least privilege and mask. Exposing customer PII is a deliberate,
      // documented choice rather than a default — WooCommerce's own MCP work
      // is actively debating the same question.
      const role = (ctx?.http?.authInfo?.extra as { role?: string } | undefined)?.role;
      const unmask = role === 'admin';

      return result({
        id: order.id,
        number: order.number,
        status: order.status,
        total: order.total,
        currency: order.currency,
        payment_method: order.payment_method_title,
        placed_at_local: toLocalDisplay(new Date(order.date_created_gmt + 'Z'), tz),
        placed_at_utc: order.date_created_gmt,
        customer: {
          name: `${order.billing?.first_name ?? ''} ${order.billing?.last_name ?? ''}`.trim() || 'Guest',
          email: unmask ? order.billing?.email : maskEmail(order.billing?.email),
          phone: unmask ? order.billing?.phone : maskPhone(order.billing?.phone),
          city: order.billing?.city,
          pii_masked: !unmask,
        },
        line_items: (order.line_items ?? []).map((li) => ({
          name: li.name,
          sku: li.sku,
          quantity: li.quantity,
          total: li.total,
        })),
        store_timezone: tz,
      });
    },
  );

  // ------------------------------------------------------- update_order_status
  server.registerTool(
    'update_order_status',
    {
      title: 'Update order status',
      description:
        'Change an order\'s status. This is consequential: WooCommerce sends customer emails and ' +
        'fires webhooks on status transitions. A no-op change is rejected rather than silently ' +
        'accepted, and an order note records which gateway user made the change.',
      // destructiveHint because the side effects (emails, webhooks, stock
      // changes) are not reversible by setting the status back.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        order_id: z.number().int().positive(),
        status: z.enum(SETTABLE_STATUSES),
        note: z.string().max(1000).optional().describe('Optional note added to the order'),
      }),
      outputSchema: z.object({
        id: z.number(),
        previous_status: z.string(),
        status: z.string(),
        message: z.string(),
      }),
    },
    async (args, ctx) => {
      const actor =
        (ctx?.http?.authInfo?.extra as { userEmail?: string; userId?: string } | undefined)?.userEmail ??
        (ctx?.http?.authInfo?.extra as { userId?: string } | undefined)?.userId ??
        'unknown gateway user';

      const r = await guarded('update_order_status', async () => {
        const current = await woo.get<WooOrder>(`/wp-json/wc/v3/orders/${args.order_id}`);
        // Reject no-ops. WooCommerce's own canonical ability does this, and it
        // keeps the agent from "successfully" doing nothing.
        if (current.status === args.status) {
          throw new WooError(
            `order ${args.order_id} is already "${args.status}", so nothing was changed`,
            409,
            'woo_mcp_noop',
          );
        }
        const updated = await woo.post<WooOrder>(`/wp-json/wc/v3/orders/${args.order_id}`, {
          status: args.status,
        });

        // Attribution that survives in WooCommerce itself, not only in our
        // audit log: a merchant looking at the order sees who did this.
        const noteText =
          `Status changed to ${args.status} via the Urumi MCP gateway by ${actor}.` +
          (args.note ? ` Note: ${args.note}` : '');
        await woo
          .post(`/wp-json/wc/v3/orders/${args.order_id}/notes`, { note: noteText, customer_note: false })
          .catch((err) => log.warn('could not add order note', { err: String(err) }));

        return { previous: current.status, updated };
      });
      if (!r.ok) return errorResult(r.message);

      return result({
        id: r.value.updated.id,
        previous_status: r.value.previous,
        status: r.value.updated.status,
        message:
          `Order ${r.value.updated.number} moved from "${r.value.previous}" to ` +
          `"${r.value.updated.status}". WooCommerce may have emailed the customer.`,
      });
    },
  );

  log.info('registered tools', {
    tools: ['list_products', 'create_product', 'list_orders', 'get_order', 'update_order_status'],
    store: cfg.storeLabel,
  });
}
