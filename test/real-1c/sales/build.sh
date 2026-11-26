#!/bin/bash
# Rebuilds the base "sales" in the running container onec-real: 1C's example dump, plus config/, then seed.py.
set -eu
cd "$(dirname "$0")"
docker exec onec-real rm -rf /tmp/sales-config
docker cp config onec-real:/tmp/sales-config
docker exec -i onec-real bash -eu <<'IN'
# Designer must not read the rest of this script from stdin.
onec() { /data/bin/onec.sh "$@" </dev/null; }
onec create sales
onec restore sales /data/examples/sales-invoice.dt
onec dump sales /tmp/sales-xml
cp -r /tmp/sales-config/. /tmp/sales-xml/
sed -i 's|</ChildObjects>|<Role>FullRights</Role><Role>Reader</Role><Role>ProductsOnly</Role><CommonModule>Setup</CommonModule><HTTPService>setup</HTTPService><Constant>PriceCurrency</Constant><Enum>ProductKinds</Enum><InformationRegister>Prices</InformationRegister>&|' /tmp/sales-xml/Configuration.xml
sed -i 's|</ChildObjects>|<Attribute uuid="d99f417d-9548-46ff-98f5-fe62bdb8c9d8"><Properties><Name>Kind</Name><Type><v8:Type>cfg:EnumRef.ProductKinds</v8:Type></Type></Properties></Attribute>&|' /tmp/sales-xml/Catalogs/Products.xml
onec load sales /tmp/sales-xml
[ -f /var/www/1c/sales/default.vrd ] || onec publish sales
# Apache keeps the old base files open and would go on serving the deleted base.
apache2ctl graceful
IN
sleep 3
curl -fsS -X POST http://127.0.0.1:18080/sales/hs/setup/run
python3 seed.py
