/**
 * Body parsing for /mcp, answering in JSON-RPC rather than in Express defaults.
 *
 * THREE THINGS THIS DOES THAT express.json() ALONE DOES NOT
 *
 * 1. A malformed body becomes JSON-RPC error -32700, Parse error, with a null
 *    id because the id could not be read. express.json() hands the failure to
 *    Express's default error handler, which answers 400 with an HTML page --
 *    `<pre>Bad Request</pre>` -- so a client that sent JSON-RPC got back HTML.
 *
 * 2. A JSON-RPC BATCH is refused. MCP removed batching in revision 2025-06-18,
 *    so every revision this gateway speaks forbids it, and the SDK transport
 *    executed array bodies anyway: a batch of two pings came back as two
 *    results over SSE with a 200. That is not only a conformance failure. A
 *    batch is a way to get several calls past anything that inspects one
 *    request at a time -- the per-request envelope, the Mcp-Method header, the
 *    rate limiter -- and it leaves the audit log with one HTTP request standing
 *    for several tool calls.
 *
 * 3. An oversized body becomes 413 with -32600 rather than -32700: the JSON may
 *    be perfectly well formed and simply larger than this endpoint accepts.
 *
 * WHY THE PARSER IS AN ARGUMENT
 *
 * So the four branches can be tested without a socket. Each of the three faults
 * above was found in production code that looked right when read, and the
 * batch one is a control, so it gets a test rather than a comment.
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { log } from '../log.js';

function rpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', id: null, error: { code, message } });
}

export function createMcpBodyParser(parser: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    parser(req, res, (err: unknown) => {
      if (err) {
        if ((err as { type?: string }).type === 'entity.too.large') {
          rpcError(res, 413, -32600, 'Invalid Request: the request body exceeds 4 MB');
          return;
        }
        log.debug('malformed MCP request body', {
          type: String((err as { type?: string }).type),
        });
        rpcError(res, 400, -32700, 'Parse error: the request body is not valid JSON');
        return;
      }

      if (Array.isArray(req.body)) {
        log.warn('refused a JSON-RPC batch', { size: req.body.length });
        rpcError(
          res,
          400,
          -32600,
          'Invalid Request: JSON-RPC batching was removed from MCP in revision ' +
            '2025-06-18. Send one request per HTTP POST.',
        );
        return;
      }

      next();
    });
  };
}
