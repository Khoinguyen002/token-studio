# Additional project directories

An agent with a single filesystem root can expose extra directories to the
Token Studio project picker. Set `SF_FS_ROOTS` on the agent process to a JSON
object mapping names to absolute directory paths. For a systemd user service,
add a drop-in for `ssh-fleet-agent.service`:

```ini
[Service]
Environment='SF_FS_ROOTS={"Services":"/srv"}'
```

Reload the user manager and restart the agent during a maintenance window.
This interrupts its tunnels. In Add Project, open `@Services` and select a
directory such as `bds-dev`. The stored project path is `@Services/bds-dev`.
Existing paths stay relative to the original root. The agent resolves the same
alias for file requests, shell working directories and remote commands.

Choose a stable name starting with an ASCII letter or digit, followed by
letters, digits, underscores or hyphens (64 characters total). Invalid JSON,
invalid names or relative paths disable the extra roots. Missing directories
are omitted. A real home entry with the same name takes precedence.
Avoid changing or removing aliases while projects depend on them.
Only configure directories intended for access by this node's users.
