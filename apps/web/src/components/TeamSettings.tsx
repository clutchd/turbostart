import { type TeamPolicy, LOGIN_SCOPES, SESSION_HOURS } from "@turbostart/core";
import { useState } from "react";
import {
  type DashboardMember,
  type DashboardTeam,
  type AccountInfo,
  addTeamMember,
  updateTeamMember,
  removeTeamMember,
  updateTeamSettings,
  openIdentity,
} from "../api.ts";
import { AgentKeys } from "./AgentKeys.tsx";
import {
  UsersIcon,
  ShieldIcon,
  CodeIcon,
  WindowIcon,
  GlobeIcon,
  PlusIcon,
  ArrowUpRightIcon,
  ServerIcon,
  CloseIcon,
} from "./Icons.tsx";
import { SettingsHeader, useMutation } from "./SettingsFeedback.tsx";
import { SharedKeys } from "./SharedKeys.tsx";
import "./team-settings.css";

const pages = [
  { id: "members", name: "Members", Icon: UsersIcon },
  { id: "permissions", name: "Permissions", Icon: ShieldIcon },
  { id: "identity", name: "Single sign-on", Icon: GlobeIcon },
  { id: "keys", name: "Agent keys", Icon: CodeIcon },
  { id: "workspace", name: "Workspace", Icon: WindowIcon },
] as const;

export type SettingsPage = (typeof pages)[number]["id"];
type Props = {
  team: DashboardTeam;
  account: AccountInfo;
  page: SettingsPage;
  onNavigate: (page: SettingsPage) => void;
  onProvision: (email: string) => void;
  onServer: (handle: string) => void;
  onDelete: () => void;
  canDelete: boolean;
  reload: () => Promise<void>;
};

export function TeamSettings(props: Props) {
  const { team, page, onNavigate } = props;
  const owner = team.role === "owner";
  const choices = pages.filter((p) => owner || p.id !== "keys");
  const current = choices.find((item) => item.id === page)?.id ?? "members";
  return (
    <div className="team-settings">
      <nav aria-label="Team settings" className="team-rail">
        {choices.map(({ id, name, Icon }) => (
          <button
            type="button"
            key={id}
            aria-current={current === id ? "page" : undefined}
            onClick={() => onNavigate(id)}
          >
            <Icon className="size-4" />
            <span>{name}</span>
            {id === "members" && <small>{team.members.length}</small>}
            {id === "identity" && team.identity.verified && (
              <span aria-label="Sign-in tested" className="team-dot" />
            )}
          </button>
        ))}
      </nav>
      <section className="team-page" key={current}>
        {current === "members" && <Members {...props} />}
        {current === "permissions" && <Permissions {...props} />}
        {current === "identity" && <Identity {...props} />}
        {current === "keys" && owner && <AgentKeys team={team} />}
        {current === "workspace" && <Workspace {...props} />}
      </section>
    </div>
  );
}

function Members({ team, account, onProvision, onServer, reload, onNavigate }: Props) {
  const owner = team.role === "owner";
  const [query, setQuery] = useState("");
  const [inviting, setInviting] = useState(false);
  const [share, setShare] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const { run, busy, notice, clear } = useMutation();
  const members = team.members.filter((m) =>
    m.email.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const signedIn = team.members.find((m) => m.email === account.email);
  return (
    <>
      <SettingsHeader
        title="Members"
        action={
          team.canInvite && (
            <button
              type="button"
              className="btn-primary"
              aria-expanded={inviting}
              onClick={() => {
                setInviting(!inviting);
                setEditing(null);
                clear();
                setShare("");
              }}
            >
              {inviting ? <CloseIcon /> : <PlusIcon />}
              {inviting ? "Cancel" : "Invite member"}
            </button>
          )
        }
      >
        {!team.canSeeAll
          ? "You can see your own access and assigned servers."
          : team.canInvite
            ? "Manage roles, server assignments and individual access."
            : "See who belongs to this workspace and which servers they use."}
      </SettingsHeader>
      {inviting && (
        <form
          className="team-well team-invite"
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            const email = String(form.get("email")).trim().toLowerCase();
            void run(async () => {
              const result = await addTeamMember(team.slug, {
                email,
                role: form.get("role") === "admin" ? "admin" : "member",
              });
              setInviting(false);
              setQuery("");
              setShare(result.emailed ? "" : result.shareText);
              await reload();
              return result.emailed
                ? "Invitation sent to " + email + "."
                : email + " added. Email wasn’t sent. Share the invitation below.";
            });
          }}
        >
          <label>
            Email address
            <input
              className="field-input"
              type="email"
              name="email"
              placeholder="alex@example.com"
              autoComplete="off"
              required
            />
          </label>
          {owner && (
            <label>
              Role
              <select className="field-input" name="role">
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
            </label>
          )}
          <button disabled={busy} className="btn-primary">
            {busy ? "Adding…" : "Add member"}
          </button>
        </form>
      )}
      {notice}
      {share && (
        <textarea
          className="field-input"
          aria-label="Invitation to share"
          rows={4}
          onFocus={(e) => e.currentTarget.select()}
          value={share}
          readOnly
        />
      )}
      {team.members.length > 5 && (
        <input
          type="search"
          className="field-input"
          placeholder="Find by email"
          aria-label="Find a member"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      <div className="team-roster">
        {members.map((member) => {
          const mine = member.email === account.email;
          const editable =
            member.role !== "owner" && (owner || (team.canInvite && member.role === "member"));
          const servers = team.servers.filter((s) => s.ownerEmail === member.email);
          const allowed =
            member.role !== "member" || (member.provisionOverride ?? team.membersCanProvision);
          return (
            <div className="team-person" key={member.id}>
              <div className="team-person-line">
                <span className="team-avatar" aria-hidden="true">
                  {member.email.slice(0, 2).toUpperCase()}
                </span>
                <div className="min-w-0">
                  <div className="team-address">
                    {member.email}
                    {mine && <span> You</span>}
                  </div>
                  <div className="team-fine">
                    {allowed ? "Can create servers" : "Can’t create servers"}
                    {member.provisionOverride != null && " · Custom"}
                    {team.identity.linked &&
                      (member.workosLinked ? " · WorkOS linked" : " · Email only")}
                  </div>
                </div>
                <span className="team-role" data-role={member.role}>
                  {member.role}
                </span>
                <div className="team-actions">
                  {team.canProvision && (mine || team.role !== "member") && (
                    <button
                      type="button"
                      className="btn-ghost"
                      aria-label={"New server for " + member.email}
                      title="New server"
                      onClick={() => onProvision(member.email)}
                    >
                      <PlusIcon /> Server
                    </button>
                  )}
                  {editable && (
                    <button
                      type="button"
                      className="btn-secondary"
                      aria-expanded={editing === member.id}
                      aria-label={"Manage " + member.email}
                      onClick={() => {
                        setEditing(editing === member.id ? null : member.id);
                        setInviting(false);
                        clear();
                      }}
                    >
                      {editing === member.id ? "Close" : "Manage"}
                    </button>
                  )}
                </div>
              </div>
              {servers.length > 0 && (
                <div className="team-servers">
                  {servers.map((s) => (
                    <button
                      type="button"
                      key={s.id}
                      onClick={() => onServer(s.handle)}
                      title={s.status}
                    >
                      <ServerIcon className="size-3" />
                      {s.handle}.turbostart.dev
                    </button>
                  ))}
                </div>
              )}
              {editing === member.id && editable && (
                <MemberAccess
                  member={member}
                  team={team}
                  assigned={!!servers.length}
                  done={async () => {
                    await reload();
                    setEditing(null);
                  }}
                />
              )}
            </div>
          );
        })}
        {!members.length && <p className="py-5 text-center">No members match that email.</p>}
      </div>
      <div className="team-foot">
        <ShieldIcon />
        <span>
          {team.loginPolicy === "optional"
            ? "Email sign-in is available."
            : (team.loginPolicy === "sso" ? "Company SSO" : "WorkOS") +
              " required for " +
              scopeNames[team.loginScope].toLowerCase() +
              "."}{" "}
          {team.identity.linked && !signedIn?.workosLinked
            ? "Connect your account to use WorkOS."
            : ""}
        </span>
        <button className="text-link" type="button" onClick={() => onNavigate("identity")}>
          Sign-in settings
        </button>
      </div>
    </>
  );
}

function MemberAccess({
  team,
  member,
  assigned,
  done,
}: {
  team: DashboardTeam;
  member: DashboardMember;
  assigned: boolean;
  done: () => Promise<void>;
}) {
  const [role, setRole] = useState(member.role === "admin" ? "admin" : "member");
  const [removing, setRemoving] = useState(false);
  const { run, busy, notice } = useMutation();
  const owner = team.role === "owner";
  return (
    <div className="team-well">
      {owner && !removing && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const value = new FormData(e.currentTarget).get("create");
            void run(async () => {
              await updateTeamMember(team.slug, member.id, {
                role: role === "admin" ? "admin" : "member",
                provisionOverride: !value || value === "inherit" ? null : value === "yes",
              });
              await done();
            });
          }}
        >
          <div className="team-fields">
            <label>
              Role
              <select
                className="field-input"
                value={role}
                onChange={(e) => setRole(e.target.value)}
              >
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
            </label>
            {role === "member" && (
              <label>
                Server creation
                <select
                  name="create"
                  className="field-input"
                  defaultValue={
                    member.provisionOverride == null
                      ? "inherit"
                      : member.provisionOverride
                        ? "yes"
                        : "no"
                  }
                >
                  <option value="inherit">
                    Default · {team.membersCanProvision ? "Allow" : "Block"}
                  </option>
                  <option value="yes">Always allow</option>
                  <option value="no">Always block</option>
                </select>
              </label>
            )}
          </div>
          <p>
            {role === "admin"
              ? "Admins can manage all servers and " +
                (team.adminsCanInvite ? "invite and remove members." : "rename this workspace.")
              : "An individual rule takes priority over the workspace default."}
          </p>
          <button className="btn-primary" disabled={busy}>
            Save access
          </button>
        </form>
      )}
      {removing ? (
        <>
          <p>
            Remove {member.email} from this workspace? Review paired devices in T3 Code separately.
          </p>
          <div className="team-buttons">
            <button
              type="button"
              className="btn-danger"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await removeTeamMember(team.slug, member.id);
                  await done();
                })
              }
            >
              Confirm removal
            </button>
            <button type="button" className="btn-ghost" onClick={() => setRemoving(false)}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <div className="team-buttons">
          <button
            type="button"
            disabled={assigned || busy}
            className="btn-danger-ghost"
            onClick={() => setRemoving(true)}
          >
            Remove member
          </button>
          {assigned && <p>Reassign their servers first.</p>}
        </div>
      )}
      {notice}
    </div>
  );
}

const policies = [
  [
    "membersCanProvision",
    "Create servers",
    "Members can order servers for themselves. New servers on a subscription can incur charges.",
  ],
  [
    "membersSeeAll",
    "Access everyone’s servers",
    "Members can see the team roster, pair devices and operate servers assigned to other people.",
  ],
  [
    "membersCanDelete",
    "Delete assigned servers",
    "Members can permanently remove servers assigned to them.",
  ],
  [
    "adminsCanInvite",
    "Manage membership",
    "Admins can invite or remove regular members. Only the owner can grant admin access.",
  ],
] as const;
function Permissions({ team, reload, onNavigate }: Props) {
  const owner = team.role === "owner";
  const { run, busy, notice } = useMutation();
  return (
    <>
      <SettingsHeader title="Permissions">
        Set the default access for each role. Owners keep control of billing, sign-in and agent
        keys.
      </SettingsHeader>
      {policies.map(([key, title, detail], i) => (
        <div key={key}>
          {(i === 0 || i === 3) && <h3>{i === 0 ? "Members" : "Admins"}</h3>}
          <div className="team-rule">
            <div>
              <h4>{title}</h4>
              <p>{detail}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-label={title}
              aria-checked={team[key]}
              disabled={!owner || busy}
              onClick={() =>
                void run(async () => {
                  await updateTeamSettings(team.slug, { [key]: !team[key] });
                  await reload();
                  return "Permissions updated.";
                })
              }
            >
              <span />
            </button>
          </div>
        </div>
      ))}
      {notice}
      <div className="team-foot">
        <UsersIcon />
        <span>
          {owner
            ? "Override server creation for an individual member."
            : "Only the owner can change permissions."}
        </span>
        <button type="button" className="text-link" onClick={() => onNavigate("members")}>
          View members
        </button>
      </div>
    </>
  );
}
const scopeNames = {
  everyone: "All admins and members",
  admins: "Admins only",
  members: "Members only",
} as const;

export function WorkspaceGate({ team, message }: { team: DashboardTeam; message?: string }) {
  const { busy, run, notice } = useMutation();
  return (
    <div className="team-page team-gate">
      <ShieldIcon className="size-7 text-[var(--accent)]" />
      <h2>Sign in to {team.name}</h2>
      <p>
        {team.loginPolicy === "sso"
          ? "Use your company’s single sign-on through WorkOS."
          : "Verify your identity with WorkOS to access this workspace."}
      </p>
      {message && <p role="alert">{message}</p>}
      {team.identity.configured ? (
        <button
          type="button"
          className="btn-primary"
          disabled={busy}
          onClick={() => void run(() => openIdentity(team.slug, "login"))}
        >
          {busy ? "Opening WorkOS…" : "Continue with WorkOS"}
          <ArrowUpRightIcon />
        </button>
      ) : (
        <p>Contact your workspace owner to restore sign-in.</p>
      )}
      {notice}
    </div>
  );
}

function Identity({ team, reload }: Props) {
  const { run, busy, notice } = useMutation();
  const { identity } = team;
  const owner = team.role === "owner";
  const [policy, setPolicy] = useState(team.loginPolicy);
  const [scope, setScope] = useState(team.loginScope);
  const [hours, setHours] = useState(team.loginHours);
  function open(action: Parameters<typeof openIdentity>[1]) {
    void run(async () => {
      await openIdentity(team.slug, action);
      if (action === "connect") {
        await reload();
        return "Connected to WorkOS. Test your sign-in next.";
      }
    });
  }
  const changed =
    team.loginPolicy !== policy || team.loginScope !== scope || hours !== team.loginHours;
  const configured = identity.configured;
  const linked = configured && identity.linked;
  const canRequire = linked && identity.verified;
  const canRequireSSO = canRequire && identity.enterpriseEnabled && identity.ssoVerified;
  return (
    <>
      <SettingsHeader title="Single sign-on">
        Use WorkOS to connect your organization’s identity provider. Each person still needs a
        TurboStart invitation.
      </SettingsHeader>
      <div className="team-well">
        <div className="team-rule">
          <div>
            <h4>WorkOS organization</h4>
            <p>
              {!configured
                ? "WorkOS isn’t enabled here yet. You can sign in with an email code."
                : !linked
                  ? owner
                    ? "Connect this workspace, then sign in once to verify your setup."
                    : "Your owner hasn’t connected a WorkOS organization."
                  : identity.method
                    ? "Signed in using " + identity.method + "."
                    : identity.verified
                      ? "Your owner tested WorkOS. Sign in to link your own identity."
                      : "Connected. The owner needs to test sign-in."}
            </p>
          </div>
          {configured && (linked || owner) && (
            <button
              className="btn-primary"
              disabled={busy}
              type="button"
              onClick={() => open(linked ? "login" : "connect")}
            >
              {linked ? (owner ? "Test sign-in" : "Sign in") : "Connect WorkOS"}
              <ArrowUpRightIcon />
            </button>
          )}
        </div>
        {linked && owner && (
          <>
            <div className="team-rule">
              <div>
                <h4>Email domains</h4>
                <p>Verify a domain in the WorkOS Admin Portal.</p>
              </div>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => open("domain_verification")}
              >
                Manage domains
                <ArrowUpRightIcon />
              </button>
            </div>
            <div className="team-rule">
              <div>
                <h4>Company SSO</h4>
                <p>
                  {!identity.enterpriseEnabled
                    ? "Enterprise SSO is not enabled for this workspace."
                    : identity.ssoVerified
                      ? "Your SSO test succeeded."
                      : "Configure your provider, then test sign-in using company SSO."}
                </p>
              </div>
              {identity.enterpriseEnabled && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => open("sso")}
                >
                  Set up SSO
                  <ArrowUpRightIcon />
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {linked && (
        <p>
          WorkOS sign-in opens only this workspace. Sign out and use email to switch workspaces.
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const patch: Partial<TeamPolicy> = {
              loginPolicy: policy,
              loginScope: scope,
              loginHours: hours,
            };
            await updateTeamSettings(team.slug, patch);
            await reload();
            return "Sign-in policy saved.";
          });
        }}
      >
        <h3>Sign-in policy</h3>
        <div className="team-fields">
          <label>
            Required method
            <select
              className="field-input"
              disabled={!owner || busy || (!canRequire && team.loginPolicy === "optional")}
              value={policy}
              onChange={(e) => setPolicy(e.target.value as typeof policy)}
            >
              <option value="optional">Allow email sign-in</option>
              <option disabled={!canRequire} value="workos">
                Require WorkOS
              </option>
              <option disabled={!canRequireSSO} value="sso">
                Require company SSO
              </option>
            </select>
          </label>
          <label>
            Apply to
            <select
              className="field-input"
              disabled={!owner || busy || policy === "optional"}
              value={scope}
              onChange={(e) => setScope(e.target.value as typeof scope)}
            >
              {LOGIN_SCOPES.map((s) => (
                <option key={s} value={s}>
                  {scopeNames[s]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="team-rule">
          <div>
            <h4>WorkOS session length</h4>
            <p>After this time, sign in again to continue using the dashboard.</p>
          </div>
          <select
            className="field-input"
            aria-label="WorkOS session length"
            disabled={!owner || busy || !linked}
            value={hours}
            onChange={(e) => setHours(Number(e.target.value) as typeof hours)}
          >
            {SESSION_HOURS.map((h) => (
              <option key={h} value={h}>
                {h} hours
              </option>
            ))}
          </select>
        </div>
        <p>
          {owner
            ? "Only tested methods can be required. You can always recover owner access by email."
            : "The owner controls this policy."}{" "}
          Paired T3 Code devices and agent keys have separate access.
        </p>
        {owner && (
          <button className="btn-primary" disabled={busy || !changed}>
            Save sign-in policy
          </button>
        )}
      </form>
      {notice}
    </>
  );
}

function Workspace({ team, canDelete, reload, onDelete }: Props) {
  const { busy, run, notice } = useMutation();
  const [name, setName] = useState(team.name);
  return (
    <>
      <SettingsHeader title="Workspace">
        Use <code>{team.slug}</code> for WorkOS sign-in, the CLI and MCP.
      </SettingsHeader>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await updateTeamSettings(team.slug, { name: name.trim() });
            await reload();
            return "Workspace renamed.";
          });
        }}
      >
        <label>
          Display name
          <input
            className="field-input"
            readOnly={team.role === "member"}
            value={name}
            onChange={(e) => setName(e.target.value)}
            minLength={2}
            maxLength={48}
          />
        </label>
        {team.role !== "member" && (
          <button
            className="btn-primary"
            disabled={busy || name.trim() === team.name || name.trim().length < 2}
          >
            Save name
          </button>
        )}
      </form>
      {notice}
      {team.role === "owner" && <SharedKeys slug={team.slug} />}
      {team.role === "owner" && (
        <div className="team-rule">
          <div>
            <h4>Delete workspace</h4>
            <p>
              {canDelete
                ? "Permanently delete this workspace and revoke its agent keys."
                : team.servers.length
                  ? "Remove all servers first."
                  : "You need at least one workspace on your account."}
            </p>
          </div>
          <button
            className="btn-danger-ghost"
            disabled={!canDelete}
            type="button"
            onClick={onDelete}
          >
            Delete workspace
          </button>
        </div>
      )}
    </>
  );
}
