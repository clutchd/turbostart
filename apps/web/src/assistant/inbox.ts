export interface Sender {
  address: string;
  name: string;
  count: number;
}
export interface Scan {
  senders: Sender[];
  messages: number;
}
export const sample: Scan = {
  messages: 145,
  senders: [
    { name: "The Daily Deal", address: "hello@dailydeal.example", count: 68 },
    { name: "Home & Garden", address: "shop@home.example", count: 41 },
    { name: "Saturday Reads", address: "weekly@reads.example", count: 24 },
    { name: "Good Shoes", address: "offers@shoes.example", count: 12 },
  ],
};

class HeadersOnly {
  private senders = new Map<string, Sender>();
  private messages = 0;
  add(from: string | undefined, unsubscribe: boolean) {
    if (!from) return;
    this.messages++;
    if (!unsubscribe) return;
    const address = from
      .match(/(?:^|<|\s)([a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]{2,})(?:>|\s|$)/i)?.[1]
      ?.toLowerCase();
    if (!address || address.length > 254) return;
    const label = from.split("<")[0]?.trim().replace(/^"|"$/g, "");
    const name =
      label && !label.includes("@") && !label.includes("=?") ? label.slice(0, 80) : address;
    const sender = this.senders.get(address);
    if (sender) sender.count++;
    else this.senders.set(address, { name, address, count: 1 });
  }
  result(): Scan {
    return {
      senders: [...this.senders.values()].sort((a, b) => b.count - a.count),
      messages: this.messages,
    };
  }
}

// Stream one line at a time. Keep only the From field and whether the sender
// offers unsubscribe. Messages may be several gigabytes in a Takeout archive.
export async function scanMail(
  files: readonly Blob[],
  progress: (value: number) => void,
  signal: AbortSignal,
) {
  const data = new HeadersOnly();
  const total = files.reduce((bytes, file) => bytes + file.size, 0);
  let consumed = 0;
  for (const file of files) {
    let reading = true,
      unsubscribe = false,
      from = "",
      continuing = false,
      partial = "",
      skip = false;
    function line(value: string) {
      if (value.startsWith("From ") || (reading && !value)) {
        if (reading) data.add(from, unsubscribe);
        reading = !!value;
        from = "";
        unsubscribe = false;
        continuing = false;
      } else if (reading) {
        if (continuing && /^[ \t]/.test(value)) from = (from + " " + value.trim()).slice(0, 512);
        else {
          continuing = /^from:/i.test(value);
          if (continuing) from = value.slice(5, 517).trim();
          else if (/^list-unsubscribe:/i.test(value)) unsubscribe = true;
        }
      }
    }
    const reader = file.stream().getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        consumed += chunk.value.length;
        const lines = (partial + decoder.decode(chunk.value, { stream: true })).split("\n");
        partial = lines.pop() ?? "";
        for (const value of lines) {
          if (!skip) line(value.endsWith("\r") ? value.slice(0, -1) : value);
          skip = false;
        }
        if (partial.length > 8192) {
          skip = true;
          partial = "";
        }
        progress(Math.floor((consumed * 100) / total));
      }
    } finally {
      await reader.cancel();
    }
    if (partial && !skip) line(partial + decoder.decode());
    if (reading) data.add(from, unsubscribe);
  }
  return data.result();
}

interface TokenResponse {
  access_token?: string;
}
declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient: (options: {
            client_id: string;
            scope: string;
            callback: (result: TokenResponse) => void;
            error_callback: () => void;
          }) => { requestAccessToken: () => void };
        };
      };
    };
  }
}
export function loadGoogle() {
  const script = document.createElement("script");
  script.src = "https://accounts.google.com/gsi/client";
  script.async = true;
  document.head.appendChild(script);
  return () => script.remove();
}

export async function scanGmail(
  clientId: string,
  progress: (value: number) => void,
  signal: AbortSignal,
) {
  const token = await new Promise<string>((resolve, reject) => {
    const oauth = window.google?.accounts.oauth2;
    if (!oauth)
      return reject(new Error("Google sign-in is unavailable. Try again or open Gmail directly."));
    const canceled = () => reject(new Error("Gmail access was canceled. You can try again."));
    oauth
      .initTokenClient({
        client_id: clientId,
        scope: "https://www.googleapis.com/auth/gmail.metadata",
        callback: (result) => (result.access_token ? resolve(result.access_token) : canceled()),
        error_callback: canceled,
      })
      .requestAccessToken();
  });
  const data = new HeadersOnly();
  async function gmail(path: string) {
    signal.throwIfAborted();
    const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages" + path, {
      headers: { Authorization: "Bearer " + token },
      signal,
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok)
      throw new Error("Gmail couldn't finish the scan. Reconnect or use a mailbox file.");
    return response.json();
  }
  const list: { messages?: { id: string }[] } = await gmail(
    "?labelIds=CATEGORY_PROMOTIONS&maxResults=100",
  );
  const messages = list.messages ?? [];
  for (let i = 0; i < messages.length; i += 5) {
    await Promise.all(
      messages.slice(i, i + 5).map(async ({ id }) => {
        const info: { payload?: { headers?: { name: string; value: string }[] } } = await gmail(
          "/" +
            encodeURIComponent(id) +
            "?format=metadata&metadataHeaders=From&metadataHeaders=List-Unsubscribe",
        );
        const headers = info.payload?.headers ?? [];
        data.add(
          headers.find((h) => h.name.toLowerCase() === "from")?.value,
          headers.some((h) => h.name.toLowerCase() === "list-unsubscribe"),
        );
      }),
    );
    progress(Math.min(100, Math.round(((i + 5) * 100) / messages.length)));
  }
  return data.result();
}
