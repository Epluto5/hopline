# Security

Please report a problem in private through **Security > Report a vulnerability** on this repository, not in a public issue. Fixes go into the newest version.

## How Hopline protects you

- Your code stays in your browser. There is no server, account, tracking or key. The last folder you opened is kept in the browser for up to a day after you open it, and removed on your next visit after that.
- The only sites it talks to are `api.github.com` and `raw.githubusercontent.com`, and only when you load something from GitHub. A content security policy in the built page makes the browser enforce this.
- It reads code but never runs it. Names and comments from a project are always shown as plain text.
- A file that would keep the parser busy too long is skipped and marked as not read.
