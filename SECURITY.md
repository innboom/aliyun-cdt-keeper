# Security policy

## Reporting a vulnerability

Do not publish AccessKey values, server passwords, instance details, or exploit
steps in a public issue. Use GitHub's private vulnerability reporting feature
for this repository when it is enabled. If private reporting is unavailable,
contact the repository owner through a private channel.

## Credential handling

- Create a dedicated Alibaba Cloud RAM user for this Worker.
- Grant only the ECS and CDT actions listed in the README.
- Store AccessKey ID and Secret as Cloudflare Worker secrets.
- Never put real credentials in source code, Wrangler variables, screenshots,
  logs, GitHub issues, or pull requests.
- Rotate and revoke credentials immediately if they may have been exposed.

## Safe defaults

The Worker has no public control endpoint. It runs only from a Cron Trigger.
Instance actions are disabled by default until ACTIONS_ENABLED is explicitly
set to true.
