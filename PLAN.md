# PLAN: kitshn exec as an SSH replacement

Plan: [#401](https://github.com/Yarden-zamir/kitshn/issues/401) (final plan comment). The full plan is in `exec-plan/plan-final.md` (a local link, not committed).

Steps, each by one agent:
1. Contracts: core types, wire.set grant cap, Ask templates and intent, shared frames and protocol messages.
2. Edge: schema 3, Pass, Asks, approval hole, Sessions proxy, reconcile, MCP, jobs, Actions, SSH CA.
3. Daemon: session endpoint, job-shim, exec ops, ports.connect, sshd trust, logs as Sessions.
4. CLI and skill: run, ssh, forward, connect, cp, do, jobs, asks wait, login, kitshn-ssh.
5. UI: Ask card, Why field, Session viewer, Action buttons, jobs.
6. Integration, docs, reviews.

This file goes before the final commit.
