# Security policy

## Reporting a vulnerability

Please report it privately, not in a public issue or pull request.

[Report a vulnerability](https://github.com/Ziyadin23/Hookrelay/security/advisories/new)
opens the form (you need a GitHub account). You can also reach it from the
repository's **Security and quality** tab, with **Report a vulnerability**.

Please include:

- what somebody could do with it;
- the steps to reproduce it: the requests, the settings, or a short script;
- the commit you tried it on.

## What to expect

One person maintains Hookrelay. You should get a first answer within a week. A
confirmed vulnerability is fixed on `main`, and a security advisory says what it
was. You are named in it if you like.

## Which versions get fixes

There are no releases yet. Only the latest commit on `main` gets fixes.

## What is not a vulnerability

- The passwords and keys written in `docker-compose.demo.yml`. They are for the
  demo, which only your own machine can reach.
- What a setting switches off on purpose, such as `ALLOW_PRIVATE_URLS=true`,
  which lets endpoints point at private addresses.
- What [Known limitations](docs/limitations.md) already describes.
