import type { ReactNode } from "react";
import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Img,
  Link,
  Preview,
  Section,
  Text,
  render,
} from "react-email";

const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif';
const copy = {
  fontSize: 16,
  lineHeight: "25px",
  margin: "0 0 22px",
  color: "#46464d",
  overflowWrap: "anywhere",
} as const;
const note = { fontSize: 14, lineHeight: "21px", margin: 0, color: "#66666e" };
const button = {
  backgroundColor: "#7c3aed",
  color: "#ffffff",
  borderRadius: 8,
  fontSize: 15,
  fontWeight: 600,
  padding: "13px 20px",
};

function Email({
  domain,
  preview,
  title,
  children,
}: {
  domain: string;
  preview: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <Html lang="en">
      <Head>
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
        <style>{`
          @media (prefers-color-scheme: dark) {
            .canvas, .canvas > table > tbody > tr > td { background-color: #0a0a0b !important; }
            .sheet { background-color: #171719 !important; border-color: #353539 !important; }
            .ink { color: #fafafa !important; }
            .copy { color: #d5d5dc !important; }
            .muted { color: #afafb9 !important; }
            .code { background-color: #2c2242 !important; color: #e6dbff !important; }
            .line { border-color: #353539 !important; }
          }
          @media only screen and (max-width: 480px) {
            .outer > tbody > tr > td { padding: 16px 10px !important; }
            .sheet > tbody > tr > td { padding: 26px 20px !important; }
            .code { font-size: 32px !important; }
          }
        `}</style>
      </Head>
      <Preview>{preview}</Preview>
      <Body className="canvas" style={{ margin: 0, backgroundColor: "#f6f6f8", fontFamily: font }}>
        <Section className="outer" style={{ padding: "40px 16px" }}>
          <Container
            className="sheet"
            style={{
              maxWidth: 480,
              padding: "36px 36px 28px",
              backgroundColor: "#ffffff",
              borderRadius: 16,
              border: "1px solid #e7e7ea",
            }}
          >
            <Text
              className="ink"
              style={{
                margin: "0 0 35px",
                color: "#131315",
                fontSize: 22,
                lineHeight: "32px",
                letterSpacing: "-1.1px",
                fontWeight: 700,
              }}
            >
              <Img
                src={`https://${domain}/turbostart.png`}
                width="32"
                height="32"
                alt=""
                style={{ display: "inline-block", verticalAlign: "middle", marginRight: 9 }}
              />
              turbostart
            </Text>
            <Heading
              className="ink"
              style={{
                color: "#131315",
                fontSize: 26,
                lineHeight: "32px",
                fontWeight: 650,
                letterSpacing: "-0.9px",
                overflowWrap: "anywhere",
                margin: "0 0 10px",
              }}
            >
              {title}
            </Heading>
            {children}
            <Hr className="line" style={{ borderColor: "#e7e7ea", margin: "28px 0 20px" }} />
            <Link
              className="muted"
              href={`https://${domain}`}
              style={{ ...note, textDecoration: "none" }}
            >
              {domain}
            </Link>
          </Container>
        </Section>
      </Body>
    </Html>
  );
}

export async function signInEmail(domain: string, code: string, expiresAt: Date) {
  const minutes = Math.ceil((expiresAt.getTime() - Date.now()) / 60_000);
  if (!/^\d{6}$/.test(code) || !Number.isFinite(minutes) || minutes <= 0)
    throw new Error("Invalid sign-in challenge.");
  const expiry = `This code expires in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  const safety = "Never share this code. Didn’t request it? Ignore this email.";
  return {
    subject: "Your TurboStart sign-in code",
    text: [`Your TurboStart sign-in code is ${code}.`, expiry, safety].join("\n\n"),
    html: await render(
      <Email
        domain={domain}
        title="Your sign-in code"
        preview={`Use this code to sign in to TurboStart. ${expiry}`}
      >
        <Text className="copy" style={copy}>
          Enter this code in TurboStart to continue.
        </Text>
        <Text
          className="code"
          style={{
            textAlign: "center",
            backgroundColor: "#f3efff",
            color: "#5b21b6",
            fontFamily: 'ui-monospace, "SFMono-Regular", Consolas, monospace',
            fontWeight: 600,
            fontSize: 38,
            lineHeight: "48px",
            padding: "20px 0 20px 6px",
            letterSpacing: "6px",
            borderRadius: 10,
            margin: "0 0 18px",
            whiteSpace: "nowrap",
          }}
        >
          {code}
        </Text>
        <Text className="copy" style={{ ...copy, marginBottom: 12 }}>
          {expiry}
        </Text>
        <Text className="muted" style={note}>
          {safety}
        </Text>
      </Email>,
    ),
  };
}

export function teamInviteEmail(
  input: {
    baseDomain: string;
    teamName: string;
    invitedByEmail: string;
    membersCanProvision: boolean;
  },
  loginUrl: string,
) {
  return render(
    <Email
      domain={input.baseDomain}
      title={`Join ${input.teamName}`}
      preview={`${input.invitedByEmail} added you to a TurboStart workspace.`}
    >
      <Text className="copy" style={copy}>
        <strong>{input.invitedByEmail}</strong> added you to <strong>{input.teamName}</strong> on
        TurboStart.{" "}
        {input.membersCanProvision
          ? "Sign in to access team servers or create your own."
          : "Sign in to access the servers assigned to you."}
      </Text>
      <Button style={button} href={loginUrl}>
        Open workspace
      </Button>
    </Email>,
  );
}

export function serverReadyEmail(
  input: {
    baseDomain: string;
    publicUrl: string;
    teamName: string;
    invitedByEmail?: string;
  },
  connectUrl: string,
) {
  return render(
    <Email
      domain={input.baseDomain}
      title="Your server is ready"
      preview="Open T3 Code in your browser or pair your phone."
    >
      <Text className="copy" style={copy}>
        {input.invitedByEmail ? (
          <>
            <strong>{input.invitedByEmail}</strong> assigned you a server in{" "}
            <strong>{input.teamName}</strong>.{" "}
          </>
        ) : (
          "Your private T3 Code server is ready at "
        )}
        <strong>{input.publicUrl}</strong>
      </Text>
      <Button style={button} href={connectUrl}>
        Open or pair server
      </Button>
      <Text className="muted" style={{ ...note, marginTop: 22 }}>
        Sign in with your email. Open the server in a browser or scan its QR code in T3 Code. You
        can also paste the pairing link into the Address field under Add environment.
      </Text>
      <Text className="muted" style={{ ...note, marginTop: 12 }}>
        Connect your own Claude, Codex, or Gemini account inside T3 Code.
        {!input.invitedByEmail && " Manage your subscription in Billing on the dashboard."}
      </Text>
    </Email>,
  );
}
