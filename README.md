# Mankai Sync

A simple sync server for [Mankai](https://github.com/mankai-app/mankai),

## Setup with Docker Compose

1. Copy the example config:

   ```sh
   cp config.example.json config.json
   ```

2. Edit `config.json`: set a random JWT secret of at least 32 characters and configure your users with either `password` or `passwordHash` (recommended). Keep the default host, port, and database path.

3. Build and start the server:

   ```sh
   docker compose up --build -d
   ```

The server runs at `http://localhost:3000`. Data is saved in the `data` Docker volume.

## Password Hashing

Each user in `config.json` must specify either `password` (plaintext) or `passwordHash` (an Argon2id hash), not both.

Generate an Argon2id hash with Bun:

```sh
bun -e 'console.log(await Bun.password.hash("your-password"))'
```

Or without Bun installed locally, using Docker:

```sh
docker run --rm oven/bun:1.3.14-slim bun -e 'console.log(await Bun.password.hash("your-password"))'
```

Copy the resulting `$argon2id$...` string into the user's `passwordHash` field in `config.json`.
