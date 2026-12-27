import { useMemo, useState } from "react";
import {
  type DashboardMember,
  type DashboardTeam,
  type AccountInfo,
  addTeamMember,
  updateTeamMember,
  removeTeamMember,
  updateTeamSettings,
  serverDomain,
} from "../api.ts";
import { AgentKeys } from "./AgentKeys.tsx";
import {
  UsersIcon,
  ShieldIcon,
  CodeIcon,
  WindowIcon,
  PlusIcon,
  ServerIcon,
  CloseIcon,
} from "./Icons.tsx";
import { SettingsHeader, useMutation } from "./SettingsFeedback.tsx";
import { SharedKeys } from "./SharedKeys.tsx";
import "./team-settings.css";

const pages = [
  { id: "members", name: "Members", Icon: UsersIcon },
  { id: "permissions", name: "Permissions", Icon: ShieldIcon },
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
          </button>
        ))}
      </nav>
      <section className="team-page" key={current}>
        {current === "members" && <Members {...props} />}
        {current === "permissions" && <Permissions {...props} />}
        {current === "keys" && owner && <AgentKeys team={team} />}
        {current === "workspace" && <Workspace {...props} />}
      </section>
    </div>
  );
}

function Members({ team, account, onProvision, onServer, reload }: Props) {
  const owner = team.role === "owner";
  const [query, setQuery] = useState("");
  const [inviting, setInviting] = useState(false);
  const [share, setShare] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const { run, busy, notice, clear } = useMutation();
  const serversByOwner = useMemo(() => {
    const map = new Map<string, DashboardTeam["servers"][number][]>();
    for (const server of team.servers) {
      if (server.ownerEmail === undefined) continue;
      const list = map.get(server.ownerEmail);
      if (list) list.push(server);
      else map.set(server.ownerEmail, [server]);
    }
    return map;
  }, [team.servers]);
  const members = team.members.filter((m) =>
    m.email.toLowerCase().includes(query.trim().toLowerCase()),
  );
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
          const servers = serversByOwner.get(member.email) ?? [];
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
                      (member.workosLinked ? " · WorkOS linked" : " · Linking…")}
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
                      {s.handle}.{serverDomain()}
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
        <span>Members sign in with a code sent to their email address.</span>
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
            Remove {member.email} from this workspace? Paired devices keep access. Review
            Connections on each server.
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
    "Members can see the full roster, pair devices and operate other people’s servers. Turning this off leaves existing devices paired.",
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
        Owners and admins can always see every server in this workspace. Only owners control
        billing, sign-in and agent keys.
      </SettingsHeader>
      {policies.map(([key, title, detail], i) => (
        <div key={key}>
          {(i === 0 || i === 3) && <h3>{i === 0 ? "Members" : "Admins"}</h3>}
          <div className="team-rule">
            <div>
              <h4>{title}</h4>
              <p>
                {key === "membersSeeAll" && !team.membersSeeAll
                  ? "Members see only their own servers. Turn on to share the team roster and let members pair with and operate any server."
                  : detail}
              </p>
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
                  return key === "membersSeeAll" && team.membersSeeAll
                    ? "Members now see only their assigned servers. Existing devices stay paired."
                    : "Permissions updated.";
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
export function WorkspaceGate({ team, message }: { team: DashboardTeam; message?: string }) {
  return (
    <section className="team-page">
      <h2>{team.name}</h2>
      <p role="alert">{message ?? "Access is restricted. Contact the workspace owner."}</p>
    </section>
  );
}

function Workspace({ team, canDelete, reload, onDelete }: Props) {
  const { busy, run, notice } = useMutation();
  const [name, setName] = useState(team.name);
  return (
    <>
      <SettingsHeader title="Workspace">
        Use <code>{team.slug}</code> for the CLI and MCP.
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
