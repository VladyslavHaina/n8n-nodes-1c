#!/bin/bash
# Helpers for the real 1C container. Usage: onec.sh <command> ...
#   create <base>                         new empty file-mode base /bases/<base>
#   restore <base> <file.dt>              load a .dt dump into the base
#   load <base> <xml dir>                 load configuration from XML files and update the database
#   extension <base> <xml dir> <name>     load an extension from XML files and update the database
#   check <base> <name>                  1C's syntax check of an extension's modules
#   dump <base> <xml dir>                 dump configuration to XML files
#   publish <base>                        publish on Apache at /<base> with OData and HTTP services, one session at a time
#   apache start|restart|stop
# Designer needs the base to itself: no web request may be in flight, and Apache must be reloaded before a load.
# A base that has users needs ONEC_USER=<a user with full rights> (the Training version has no passwords). Logs go to /data/out/<base>-<command>.log.
set -u
P=/opt/1cv8t/x86_64/8.3.27.1688
cmd=${1:-}; base=${2:-}
log=/data/out/$base-$cmd.log
designer() { xvfb-run -a $P/1cv8t DESIGNER /F "/bases/$base" ${ONEC_USER:+/N "$ONEC_USER"} "$@" /Out "$log" /DisableStartupDialogs /DisableStartupMessages; rc=$?; chown -R www-data:www-data "/bases/$base"; cat "$log"; return $rc; }
mkdir -p /data/out
case "$cmd" in
  create) rm -rf "/bases/$base"; xvfb-run -a $P/1cv8t CREATEINFOBASE "File=/bases/$base" /Out "$log" /DisableStartupDialogs; rc=$?; chown -R www-data:www-data "/bases/$base"; cat "$log"; exit $rc ;;
  restore) designer /RestoreIB "$3" ;;
  load) designer /LoadConfigFromFiles "$3" /UpdateDBCfg ;;
  extension) designer /LoadConfigFromFiles "$3" -Extension "$4" && designer /UpdateDBCfg -Extension "$4" ;;
  check) designer /CheckModules -Server -ExternalConnection -ThickClientOrdinaryApplication -Extension "$3" ;;
  dump) rm -rf "$3"; designer /DumpConfigToFiles "$3" ;;
  publish)
    mkdir -p /var/www/1c
    $P/webinstt -publish -apache24 -wsdir "$base" -dir "/var/www/1c/$base" -connstr "File=/bases/$base;" -confpath /etc/apache2/apache2.conf
    cat > "/var/www/1c/$base/default.vrd" <<VRD
<?xml version="1.0" encoding="UTF-8"?>
<point xmlns="http://v8.1c.ru/8.2/virtual-resource-system" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" base="/$base" ib="File=/bases/$base;">
	<ws pointEnableCommon="true"/>
	<httpServices publishByDefault="true" publishExtensionsByDefault="true"/>
	<standardOdata enable="true" reuseSessions="dontuse" sessionMaxAge="20" poolSize="10" poolTimeout="5"/>
</point>
VRD
    chown -R www-data:www-data /var/www/1c "/bases/$base"; apache2ctl restart ;;
  apache) grep -q '^ServerName' /etc/apache2/apache2.conf || echo 'ServerName localhost' >> /etc/apache2/apache2.conf; apache2ctl "$base" ;;
  *) sed -n 2,11p "$0" ;;
esac
