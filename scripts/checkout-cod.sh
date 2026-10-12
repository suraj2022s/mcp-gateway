#!/usr/bin/env bash
#
# Place a real Cash-on-Delivery order through the WooCommerce Store API.
#
# Why scripted: the definition of done requires a COD checkout, and a scripted
# one can be asserted in CI and re-run before every demo take. The browser flow
# still works and is what gets recorded; this is the same path without a human.
#
# The Store API uses a Cart-Token header instead of a nonce for guest carts,
# which is what makes this possible without a session cookie jar.
#
# Usage:
#   scripts/checkout-cod.sh [--host shop.localtest.me:8080] [--base http://127.0.0.1:8080] [--product-id N]
#
# Defaults talk to the local k3d cluster through Traefik.

set -euo pipefail

HOST="shop.localtest.me:8080"
BASE="http://127.0.0.1:8080"
PRODUCT_ID=""
QTY=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --base) BASE="$2"; shift 2 ;;
    --product-id) PRODUCT_ID="$2"; shift 2 ;;
    --qty) QTY="$2"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

api() {
  local method="$1" path="$2"; shift 2
  curl -sS --max-time 30 -X "$method" "${BASE}${path}" -H "Host: ${HOST}" "$@"
}

jqq() { python3 -c "import sys,json;d=json.load(sys.stdin);print(eval('d'+sys.argv[1]))" "$1"; }

echo "==> store: http://${HOST}"

# 1. Pick a product if none was given: the first in-stock, purchasable one.
if [[ -z "$PRODUCT_ID" ]]; then
  PRODUCT_ID="$(api GET "/wp-json/wc/store/v1/products?per_page=20" \
    | python3 -c "
import sys, json
items = json.load(sys.stdin)
for p in items:
    if p.get('is_purchasable') and p.get('is_in_stock'):
        print(p['id']); break
else:
    raise SystemExit('no purchasable in-stock product found')
")"
fi
echo "==> product id: ${PRODUCT_ID}"

# 2. Open a guest cart and keep its Cart-Token. The Store API accepts that token
#    in place of a nonce, so no cookie jar or login is needed.
HDRS="$(mktemp)"
api GET "/wp-json/wc/store/v1/cart" -D "$HDRS" >/dev/null
CART_TOKEN="$(tr -d '\r' < "$HDRS" | awk 'tolower($1)=="cart-token:"{print $2}')"
rm -f "$HDRS"
if [[ -z "${CART_TOKEN}" ]]; then
  echo "ERROR: the store did not return a Cart-Token header" >&2
  exit 1
fi
echo "==> cart token acquired"

# 3. Add the product.
api POST "/wp-json/wc/store/v1/cart/add-item" \
  -H "Cart-Token: ${CART_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d "{\"id\": ${PRODUCT_ID}, \"quantity\": ${QTY}}" >/dev/null
echo "==> added ${QTY} x product ${PRODUCT_ID} to the cart"

# 4. Check out with Cash on Delivery.
#    `cod` is WooCommerce's gateway id for Cash on Delivery. It only appears as
#    an option when a shipping method exists in the matching zone, which the
#    bootstrap Job guarantees.
ORDER_JSON="$(api POST "/wp-json/wc/store/v1/checkout" \
  -H "Cart-Token: ${CART_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{
    "billing_address": {
      "first_name": "Demo", "last_name": "Shopper",
      "address_1": "12 MG Road", "city": "Bengaluru", "state": "KA",
      "postcode": "560001", "country": "IN",
      "email": "demo.shopper@example.invalid", "phone": "9999900000"
    },
    "shipping_address": {
      "first_name": "Demo", "last_name": "Shopper",
      "address_1": "12 MG Road", "city": "Bengaluru", "state": "KA",
      "postcode": "560001", "country": "IN"
    },
    "payment_method": "cod",
    "customer_note": "Placed by scripts/checkout-cod.sh"
  }')"

echo "$ORDER_JSON" | python3 -c "
import sys, json
d = json.load(sys.stdin)
if 'order_id' not in d:
    print('CHECKOUT FAILED:', json.dumps(d)[:800], file=sys.stderr)
    raise SystemExit(1)
print('==> ORDER PLACED')
print('    order_id:      ', d['order_id'])
print('    status:        ', d.get('status'))
print('    total:         ', (d.get('totals') or {}).get('total_price'), (d.get('totals') or {}).get('currency_code'))
print('    payment method:', (d.get('payment_method') or 'cod'))
"
