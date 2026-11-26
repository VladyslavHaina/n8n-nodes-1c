# 1C:Enterprise 8.3.27 Training version with Apache, for testing the n8n plugin against a real 1C. x86_64 only.
FROM debian:bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive LANG=ru_RU.UTF-8 LC_ALL=ru_RU.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      apache2 xvfb xauth locales ca-certificates curl procps fontconfig fonts-dejavu-core fonts-liberation \
      libgtk-3-0 libwebkit2gtk-4.0-37 libglib2.0-0 libgsf-1-114 libfreetype6 libodbc2 unixodbc \
      libkrb5-3 libgssapi-krb5-2 libmagickwand-6.q16-6 libenchant-2-2 libsm6 libxxf86vm1 libglu1-mesa \
    && sed -i 's/^# *\(ru_RU.UTF-8\|en_US.UTF-8\)/\1/' /etc/locale.gen && locale-gen \
    && rm -rf /var/lib/apt/lists/*
RUN --mount=type=bind,from=installer,target=/installer \
    cp /installer/setup-training-8.3.27.1688-x86_64.run /tmp/setup.run && chmod +x /tmp/setup.run \
    && /tmp/setup.run --mode unattended --enable-components client_full,ws,ru,ro \
    && rm /tmp/setup.run && find /opt -maxdepth 3 | head -20
