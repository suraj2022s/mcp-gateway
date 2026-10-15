# One image that serves the store AND runs the bootstrap.
#
# Why a custom image rather than the stock `wordpress` plus `wordpress:cli`:
#
#  1. `wordpress:cli` contains WP-CLI but NOT WordPress core. Run as a separate
#     Job it sees an empty /var/www/html (only wp-content is on the shared PVC)
#     and every command fails with "This does not seem to be a WordPress
#     installation." Putting core on the PVC instead would pin core to whatever
#     version booted first, because the entrypoint only copies it when both
#     index.php and wp-includes/version.php are absent.
#  2. The two stock images disagree on uid: `wordpress:cli` is Alpine with
#     www-data at 82, `wordpress:*-apache` is Debian at 33. Sharing a PVC
#     between them means every file the Job writes has the wrong owner. One
#     image means one uid.
#  3. WooCommerce and the theme are baked in, so bootstrap needs no outbound
#     network. That makes installs deterministic, faster, and lets the store
#     namespace keep a tighter egress policy.
#
# This also matches how Urumi describe running stores from immutable images:
# code lives in the image, state lives in the database and uploads.

FROM wordpress:7.1.3-php8.4-apache

# Pin everything. "latest" at build time would make two builds of the same
# Dockerfile produce different stores.
ARG WP_CLI_VERSION=2.12.0
ARG WOOCOMMERCE_VERSION=11.2.1
ARG STOREFRONT_VERSION=4.6.2

USER root

# pipefail, for the same reason as the gateway image: the WP-CLI download is
# checksum-verified through a pipe, and that check must not depend on which
# command happens to be last.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl unzip less default-mysql-client; \
    rm -rf /var/lib/apt/lists/*

# WP-CLI, pinned and checksum-checked.
RUN set -eux; \
    curl -fsSL -o /usr/local/bin/wp \
      "https://github.com/wp-cli/wp-cli/releases/download/v${WP_CLI_VERSION}/wp-cli-${WP_CLI_VERSION}.phar"; \
    curl -fsSL -o /tmp/wp.sha512 \
      "https://github.com/wp-cli/wp-cli/releases/download/v${WP_CLI_VERSION}/wp-cli-${WP_CLI_VERSION}.phar.sha512"; \
    echo "$(cat /tmp/wp.sha512)  /usr/local/bin/wp" | sha512sum -c -; \
    chmod +x /usr/local/bin/wp; \
    rm -f /tmp/wp.sha512; \
    su -s /bin/sh -c "wp --info --path=/usr/src/wordpress" www-data

# Pre-fetch the plugin and theme archives. The bootstrap Job installs from
# these local files, so no egress is needed at run time.
RUN set -eux; \
    mkdir -p /usr/src/urumi; \
    curl -fsSL -o /usr/src/urumi/woocommerce.zip \
      "https://downloads.wordpress.org/plugin/woocommerce.${WOOCOMMERCE_VERSION}.zip"; \
    curl -fsSL -o /usr/src/urumi/storefront.zip \
      "https://downloads.wordpress.org/theme/storefront.${STOREFRONT_VERSION}.zip"; \
    unzip -tq /usr/src/urumi/woocommerce.zip; \
    unzip -tq /usr/src/urumi/storefront.zip; \
    chmod -R a+r /usr/src/urumi

# WP-CLI writes its cache under $HOME; uid 33 has no writable home.
ENV WP_CLI_CACHE_DIR=/tmp/.wp-cli/cache \
    WP_CLI_PACKAGES_DIR=/tmp/.wp-cli/packages \
    HOME=/tmp

LABEL org.opencontainers.image.title="urumi-wordpress" \
      org.opencontainers.image.description="WordPress + WooCommerce + WP-CLI for the Urumi store chart" \
      io.urumi.woocommerce-version="${WOOCOMMERCE_VERSION}" \
      io.urumi.wp-cli-version="${WP_CLI_VERSION}"

# The upstream entrypoint still runs; it copies core into /var/www/html and
# execs apache2-foreground. The bootstrap Job overrides the command instead.
