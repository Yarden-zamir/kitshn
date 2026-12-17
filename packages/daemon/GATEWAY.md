# Local gateway

Set `KITSHN_GATEWAY_CONFIG` to an absolute JSON file path in the daemon environment. Restart the daemon after editing it. Without this variable the daemon configures no proxy. Only trusted operators should be able to edit this file, the parent directories, or the commands it runs.

This example uses a dedicated nginx instance. Include `/run/kitshn-gw/http.conf` in its HTTP context and `/run/kitshn-gw/stream.conf` in its stream context. Create the directory first. Give the daemon exclusive write access. Give the proxy group permission to traverse the directory, read the fragments and connect to sockets. Use a short path without spaces, for example a directory owned by the daemon with the proxy group and mode 2750.

```json
{
  "directory": "/run/kitshn-gw",
  "scope": {
    "provider": "nginx",
    "bind": "192.0.2.1",
    "dns": "external",
    "hostnames": ["app.example.test"],
    "httpPort": 8080,
    "tcpPorts": [2222]
  },
  "targets": [
    {
      "cardId": "app",
      "placeId": "home",
      "endpoint": "http",
      "target": { "host": "192.0.2.2", "port": 3000 }
    },
    {
      "cardId": "app",
      "placeId": "home",
      "endpoint": 2222,
      "target": { "host": "192.0.2.2", "port": 2200 },
      "offline": true
    }
  ],
  "validate": ["/usr/sbin/nginx", "-t", "-c", "/etc/nginx/gateway.conf"],
  "reload": ["/usr/sbin/nginx", "-s", "reload", "-c", "/etc/nginx/gateway.conf"]
}
```

Use actual Card and machine IDs. Each endpoint needs one mapping. For a local Site or Compose app with a daemon-managed default Unix socket, set `target` to `"local"`. For supervised services, map the service port with an explicit `{ "host": "127.0.0.1", "port": 3000 }` target on the same machine. Supply DNS and certificates separately. For HTTPS, add `https` to the scope with `port`, `certificate` and `key`. For Caddy, use provider `caddy`, omit TCP ports and mappings, import only `http.conf` and supply Caddy validation and reload commands for that Caddyfile. Commands run directly with a 15-second timeout each. A successful command exit cannot prove external reachability.

Route changes close the previous sockets and active streams before validation. A missing, ambiguous or misplaced endpoint mapping closes only its routes. The proxy keeps their hostnames and paths reserved so requests cannot fall through to another app. Check the daemon log for the affected Card and endpoint. Conflicting listener claims and scope violations still close the whole gateway. A failed validation or reload leaves forwarding closed until a successful policy refresh. The proxy must use only the generated sockets for these routes. Disable independent fallback upstreams and caches. Verify a request from the intended network after setup.

Only an endpoint with `offline: true` and an explicit offline grant may survive lease expiry. A known deadline still ends access. Lockdown, removal and daemon shutdown close routes. After restart the daemon needs fresh policy. Offline serving grants no management access.
