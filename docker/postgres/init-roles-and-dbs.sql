\set ON_ERROR_STOP on
\getenv erp_password ERP_PASSWORD
\getenv gateway_password GATEWAY_PASSWORD
CREATE ROLE retailflow_erp_app LOGIN PASSWORD :'erp_password';
CREATE ROLE retailflow_gateway_app LOGIN PASSWORD :'gateway_password';
CREATE DATABASE retailflow_erp;
CREATE DATABASE retailflow_gateway;
REVOKE ALL ON DATABASE postgres, template0, template1, retailflow_erp, retailflow_gateway FROM PUBLIC;
GRANT CONNECT ON DATABASE retailflow_erp TO retailflow_erp_app;
GRANT CONNECT ON DATABASE retailflow_gateway TO retailflow_gateway_app;

\connect retailflow_erp
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA retailflow_erp_app AUTHORIZATION retailflow_erp_app;
-- Install the bundled operator classes before the first app connection.
-- The application role never receives CREATE on the database.
CREATE EXTENSION pg_trgm WITH SCHEMA retailflow_erp_app;
\connect retailflow_gateway
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA retailflow_gateway_app AUTHORIZATION retailflow_gateway_app;
