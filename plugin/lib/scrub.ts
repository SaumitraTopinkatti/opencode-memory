const PATTERNS: { re: RegExp; label: string }[] = [
	{ re: /AKIA[0-9A-Z]{16}/, label: "AWS access key" },
	{ re: /ghp_[A-Za-z0-9]{20,}/, label: "GitHub token" },
	{ re: /gho_[A-Za-z0-9]{20,}/, label: "GitHub OAuth token" },
	{ re: /xox[bpars]-[A-Za-z0-9-]{10,}/, label: "Slack token" },
	{ re: /sk-ant-[A-Za-z0-9-]{10,}/, label: "Anthropic key" },
	{ re: /sk-[A-Za-z0-9]{20,}/, label: "secret key" },
	{
		re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
		label: "private key block",
	},
];

/** Throw if text looks like it contains a secret. Runs before every write. */
export function scrub(text: string): void {
	for (const { re, label } of PATTERNS) {
		if (re.test(text))
			throw new Error(`memory: refused write — looks like a ${label}`);
	}
}
