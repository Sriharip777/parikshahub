-- One database per service: a service can only reach its own data.
-- (Services also create their database on start if it is missing.)
CREATE DATABASE application;
CREATE DATABASE notify;
CREATE DATABASE allocation;
CREATE DATABASE scanning;
CREATE DATABASE scoring;
CREATE DATABASE results;
