// The backup stores only a choice. Executables and arguments come from this
// registry, never from the contents of an imported file.
export const applicationIds = ["builtin", "t3code", "opencode"] as const;
export const applications = {
  builtin: { name: "Turbostart" },
  t3code: {
    name: "T3 Code",
    home: "https://t3.codes/",
    executable: "t3",
    port: 3773,
    args: (port: string, project: string) => [
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      port,
      "--base-dir",
      project + "/.t3-local",
      project,
    ],
  },
  opencode: {
    name: "OpenCode",
    home: "https://opencode.ai/",
    executable: "opencode",
    port: 4096,
    args: (port: string) => ["serve", "--hostname", "127.0.0.1", "--port", port],
  },
} as const;
