# Lantern

Lantern is a small command-line tool that uploads release bundles to a storage bucket and signs them.

## Usage

```sh
lantern upload ./dist --bucket releases
```

Uploads resume after a dropped connection, and each bundle is signed with the project's signing key.
