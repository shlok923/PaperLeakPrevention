import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserProvider, Contract, getAddress } from "ethers";
import { createExamManager } from "@eplps/shared";
import "./style.css";

type NetworkStatus = {
  chainId: number;
  contract: string;
  phase: string;
  totalSubmissions: number;
  registeredSubmitters: number;
  committeeReveals: number;
  anuSubmitted: boolean;
};
type Section = "overview" | "registration" | "schedule" | "centers" | "lifecycle";
type InjectedWallet = ConstructorParameters<typeof BrowserProvider>[0] & {
  on?: (event: "accountsChanged", listener: (accounts: string[]) => void) => void;
  removeListener?: (event: "accountsChanged", listener: (accounts: string[]) => void) => void;
};
type Feedback = { kind: "info" | "pending" | "success" | "error"; text: string };

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, "") ?? "";
const PHASES = ["Setup", "Submission", "Randomness", "Generated", "Closed"];
const NAV_ITEMS: Array<{ id: Section; label: string; number: string }> = [
  { id: "overview", label: "Overview", number: "01" },
  { id: "registration", label: "People and keys", number: "02" },
  { id: "schedule", label: "Shifts and deadlines", number: "03" },
  { id: "centers", label: "Center access", number: "04" },
  { id: "lifecycle", label: "Exam lifecycle", number: "05" },
];

async function getStatus(): Promise<NetworkStatus> {
  const response = await fetch(`${API_BASE}/v1/status`);
  if (!response.ok) throw new Error("Unable to read contract status from the API");
  return response.json() as Promise<NetworkStatus>;
}

function readForm(event: React.FormEvent<HTMLFormElement>): Record<string, string> {
  event.preventDefault();
  return Object.fromEntries(new FormData(event.currentTarget).entries()) as Record<string, string>;
}

function requiredField(data: Record<string, string>, name: string): string {
  const value = data[name];
  if (!value) throw new Error(`Missing form field: ${name}`);
  return value;
}

function timestamp(value: string): bigint {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("Enter a valid date and time");
  return BigInt(Math.floor(parsed / 1000));
}

function shortAddress(address: string): string {
  return `${address.slice(0, 8)}…${address.slice(-6)}`;
}

function phaseDescription(phase: string): string {
  switch (phase) {
    case "Setup": return "Register participants and configure the exam before opening submissions.";
    case "Submission": return "Track submitted questions. Close submissions when all 450 are committed.";
    case "Randomness": return "Complete committee reveals and entropy submission, then generate the shift sets.";
    case "Generated": return "Shift sets are ready. Centers can request their assigned papers in the release window.";
    case "Closed": return "The exam is closed. The run is ready for audit.";
    default: return "Review the current on-chain exam state.";
  }
}

function AdminApp() {
  const [contract, setContract] = useState<Contract | null>(null);
  const [account, setAccount] = useState("");
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [activeSection, setActiveSection] = useState<Section>("overview");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>({ kind: "info", text: "Connect the administrator wallet to manage the exam." });

  useEffect(() => {
    const ethereum = (window as Window & { ethereum?: InjectedWallet }).ethereum;
    if (!ethereum?.on) return;
    const handleAccountsChanged = (accounts: string[]) => {
      setContract(null);
      setAccount("");
      setNetwork(null);
      setActiveSection("overview");
      setFeedback({
        kind: "info",
        text: accounts.length
          ? "Wallet account changed. Connect the selected administrator account to continue."
          : "Wallet disconnected. Connect the administrator account to continue.",
      });
    };
    ethereum.on("accountsChanged", handleAccountsChanged);
    return () => ethereum.removeListener?.("accountsChanged", handleAccountsChanged);
  }, []);

  async function connect(): Promise<void> {
    const ethereum = (window as Window & { ethereum?: InjectedWallet }).ethereum;
    if (!ethereum) throw new Error("No EVM wallet was found in this browser");
    const provider = new BrowserProvider(ethereum);
    await provider.send("eth_requestAccounts", []);
    const signer = await provider.getSigner();
    const address = getAddress(await signer.getAddress());
    const live = await getStatus();
    const chain = await provider.getNetwork();
    if (Number(chain.chainId) !== live.chainId) throw new Error(`Wallet is on chain ${chain.chainId}; expected ${live.chainId}`);
    const instance = createExamManager(live.contract, signer) as Contract;
    const admin: string = await instance.getFunction("admin")();
    if (getAddress(admin) !== address) throw new Error("Connected wallet is not the on-chain administrator");
    setContract(instance);
    setAccount(address);
    setNetwork(live);
    setActiveSection("overview");
    setFeedback({ kind: "success", text: "Administrator wallet connected." });
  }

  function disconnect(): void {
    setContract(null);
    setAccount("");
    setNetwork(null);
    setActiveSection("overview");
    setFeedback({ kind: "info", text: "Disconnected from the admin session." });
  }

  async function transact(method: string, args: readonly unknown[] = [], label = method): Promise<void> {
    if (!contract) throw new Error("Connect the administrator wallet first");
    setBusy(true);
    setFeedback({ kind: "pending", text: `Confirm ${label} in your wallet…` });
    try {
      const tx = await contract.getFunction(method)(...args);
      setFeedback({ kind: "pending", text: `${label} submitted. Waiting for confirmation…` });
      const receipt = await tx.wait();
      if (!receipt || receipt.status !== 1) throw new Error(`${label} transaction failed`);
      setNetwork(await getStatus());
      setFeedback({ kind: "success", text: `${label} confirmed · ${receipt.hash}` });
    } finally {
      setBusy(false);
    }
  }

  async function confirmAndTransact(message: string, method: string, label: string): Promise<void> {
    if (!window.confirm(message)) return;
    await transact(method, [], label);
  }

  async function refreshStatus(): Promise<void> {
    setRefreshing(true);
    try {
      setNetwork(await getStatus());
      setFeedback({ kind: "success", text: "Exam status refreshed from the contract." });
    } finally {
      setRefreshing(false);
    }
  }

  async function run(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      setFeedback({ kind: "error", text: error instanceof Error ? error.message : "The operation failed" });
    }
  }

  const submitterForm = (event: React.FormEvent<HTMLFormElement>) => {
    const data = readForm(event);
    return run(() => transact("registerSubmitter", [requiredField(data, "address"), Number(requiredField(data, "subject")), Number(requiredField(data, "entity"))], "Submitter registration"));
  };
  const committeeForm = (event: React.FormEvent<HTMLFormElement>) => {
    const data = readForm(event);
    const members = requiredField(data, "members").split(/[\n,\s]+/).filter(Boolean);
    if (members.length !== 5) return run(async () => { throw new Error("Enter exactly five committee addresses"); });
    return run(() => transact("registerCommittee", [members], "Committee registration"));
  };
  const keyHolderKeysForm = (event: React.FormEvent<HTMLFormElement>) => {
    const data = readForm(event);
    const keys = requiredField(data, "publicKeys").split(/[\n,\s]+/).filter(Boolean);
    if (keys.length !== 5 || keys.some((key) => !/^0x[0-9a-fA-F]{64}$/.test(key))) {
      return run(async () => { throw new Error("Enter five 32-byte X25519 public keys from the key holders"); });
    }
    return run(() => transact("setKeyHolderPublicKeys", [keys], "Holder key registration"));
  };
  const shiftForm = (event: React.FormEvent<HTMLFormElement>) => {
    const data = readForm(event);
    return run(() => transact("setShift", [Number(requiredField(data, "shiftId")), timestamp(requiredField(data, "start")), timestamp(requiredField(data, "end"))], "Shift configuration"));
  };
  const centerForm = (event: React.FormEvent<HTMLFormElement>) => {
    const data = readForm(event);
    return run(() => transact("registerCenter", [requiredField(data, "address"), Number(requiredField(data, "shiftId")), requiredField(data, "publicKey")], "Center registration"));
  };
  const randomnessForm = (event: React.FormEvent<HTMLFormElement>) => {
    const data = readForm(event);
    return run(() => transact("configureRandomness", [timestamp(requiredField(data, "commit")), timestamp(requiredField(data, "reveal")), timestamp(requiredField(data, "anu"))], "Randomness deadlines"));
  };
  const rescheduleForm = (event: React.FormEvent<HTMLFormElement>) => {
    const data = readForm(event);
    return run(() => transact("rescheduleShift", [Number(requiredField(data, "shiftId")), timestamp(requiredField(data, "start")), timestamp(requiredField(data, "end"))], "Shift reschedule"));
  };

  const currentPhaseIndex = Math.max(0, PHASES.indexOf(network?.phase ?? "Setup"));
  const nextSection: Section = network?.phase === "Setup" ? "registration"
    : network?.phase === "Submission" || network?.phase === "Randomness" ? "lifecycle"
      : network?.phase === "Generated" ? "centers" : "overview";

  return <div className="admin-app">
    <header className="topbar">
      <a className="brand" href="#top" onClick={() => setActiveSection("overview")}>
        <span className="brand-mark" aria-hidden="true">E</span>
        <span><strong>EPLPS</strong><small>Exam operations</small></span>
      </a>
      <div className="account-area">
        {contract ? <>
          <div className="account-identity">
            <span className="account-dot" aria-hidden="true" />
            <span><small>Administrator wallet</small><strong title={account}>{shortAddress(account)}</strong></span>
            <button className="copy-address" type="button" title="Copy full wallet address" aria-label="Copy full wallet address" onClick={() => void navigator.clipboard.writeText(account).then(() => setFeedback({ kind: "success", text: "Wallet address copied." })).catch(() => setFeedback({ kind: "error", text: "Could not copy wallet address." }))}>Copy</button>
          </div>
          <button className="button button-outline button-small" type="button" onClick={disconnect}>Log out</button>
        </> : <button className="button button-primary" type="button" disabled={busy} onClick={() => void run(connect)}>Log in with wallet</button>}
      </div>
    </header>

    {!contract ? <main className="login-main" id="top">
      <section className="login-panel">
        <div className="login-icon" aria-hidden="true">E</div>
        <h1>Sign in to exam operations</h1>
        <p>Connect the wallet registered as the contract administrator. You’ll review and approve each state-changing action in your wallet.</p>
        <button className="button button-primary button-wide" type="button" disabled={busy} onClick={() => void run(connect)}>{busy ? "Connecting…" : "Connect administrator wallet"}</button>
        <div className={`feedback feedback-${feedback.kind}`} role="status"><span className="feedback-indicator" />{feedback.text}</div>
      </section>
    </main> : <div className="workspace" id="top">
      <aside className="sidebar">
        <div className="sidebar-heading">WORKSPACE</div>
        <nav aria-label="Admin sections">
          {NAV_ITEMS.map((item) => <button key={item.id} type="button" className={`nav-item ${activeSection === item.id ? "active" : ""}`} aria-current={activeSection === item.id ? "page" : undefined} onClick={() => setActiveSection(item.id)}>
            <span className="nav-number">{item.number}</span><span>{item.label}</span>
          </button>)}
        </nav>
        <div className="sidebar-phase">
          <span className="sidebar-phase-label">Current phase</span>
          <strong>{network?.phase ?? "Loading"}</strong>
          <span className="sidebar-phase-track"><i style={{ width: `${((currentPhaseIndex + 1) / PHASES.length) * 100}%` }} /></span>
        </div>
      </aside>

      <main className="content">
        <div className="content-heading">
          <div><h1>{NAV_ITEMS.find((item) => item.id === activeSection)?.label}</h1>
            <p>{activeSection === "overview" ? phaseDescription(network?.phase ?? "") : sectionDescription(activeSection)}</p>
          </div>
          {activeSection === "overview" && <div className="heading-actions"><button className="button button-outline" type="button" disabled={refreshing} onClick={() => void run(refreshStatus)}>{refreshing ? "Refreshing…" : "Refresh status"}</button>{network?.phase !== "Closed" && <button className="button button-primary" type="button" onClick={() => setActiveSection(nextSection)}>Go to next step <span aria-hidden="true">→</span></button>}</div>}
        </div>

        <div className={`feedback feedback-${feedback.kind}`} role="status"><span className="feedback-indicator" />{feedback.text}</div>

        {activeSection === "overview" && network && <>
          <section className="phase-card" aria-label="Exam progress">
            <div className="section-title-row"><div><h2>Exam progress</h2><p>Follow the exam from setup through finalization.</p></div><span className="phase-current">{network.phase}</span></div>
            <ol className="phase-steps">{PHASES.map((phase, index) => <li key={phase} className={index < currentPhaseIndex ? "complete" : index === currentPhaseIndex ? "current" : "upcoming"}>
              <span className="step-marker">{index < currentPhaseIndex ? "✓" : String(index + 1)}</span><span>{phase}</span>
            </li>)}</ol>
          </section>
          <section className="metric-grid" aria-label="Exam status">
            <Metric label="Questions committed" value={`${network.totalSubmissions} / 450`} detail="Across all submitters" progress={network.totalSubmissions / 450} />
            <Metric label="Registered submitters" value={`${network.registeredSubmitters} / 9`} detail="One per subject and entity" progress={network.registeredSubmitters / 9} />
            <Metric label="Committee reveals" value={`${network.committeeReveals} / 5`} detail="Three valid reveals required" progress={network.committeeReveals / 5} />
            <Metric label="Relayer entropy" value={network.anuSubmitted ? "Submitted" : "Pending"} detail="Additional randomness input" progress={network.anuSubmitted ? 1 : 0} />
          </section>
          <section className="next-action-card">
            <div className="next-action-icon" aria-hidden="true">→</div>
            <div><span className="next-step-label">Next step</span><h2>{nextStepTitle(network.phase)}</h2><p>{phaseDescription(network.phase)}</p></div>
            {network.phase !== "Closed" && <button className="button button-outline" type="button" onClick={() => setActiveSection(nextSection)}>Open section</button>}
          </section>
        </>}

        {activeSection === "registration" && <div className="card-grid">
          <section className="card"><div className="card-heading"><span className="card-index">01</span><div><h2>Register submitter</h2><p>Assign one wallet to a subject and entity.</p></div></div><form onSubmit={submitterForm}>
            <label>Wallet address<input name="address" required placeholder="0x…" /></label>
            <div className="form-row"><label>Subject<select name="subject"><option value="0">Physics</option><option value="1">Chemistry</option><option value="2">Maths</option></select></label><label>Entity<select name="entity"><option value="0">Entity 1</option><option value="1">Entity 2</option><option value="2">Entity 3</option></select></label></div>
            <button className="button button-primary" disabled={busy}>Register submitter</button>
          </form></section>
          <section className="card"><div className="card-heading"><span className="card-index">02</span><div><h2>Register committee</h2><p>Five members provide randomness and hold question-key shares.</p></div></div><form onSubmit={committeeForm}>
            <label>Wallet addresses <span className="label-hint">Enter exactly five, one per line, in share order.</span><textarea name="members" required rows={5} placeholder={'0x…\n0x…\n0x…\n0x…\n0x…'} /></label>
            <button className="button button-primary" disabled={busy}>Register five members</button>
          </form></section>
          <section className="card"><div className="card-heading"><span className="card-index">03</span><div><h2>Register holder keys</h2><p>Shares are encrypted to these public keys before submission.</p></div></div><form onSubmit={keyHolderKeysForm}>
            <label>X25519 public keys <span className="label-hint">Use the same order as the committee wallets.</span><textarea name="publicKeys" required rows={5} placeholder={'0x…\n0x…\n0x…\n0x…\n0x…'} /></label>
            <button className="button button-primary" disabled={busy}>Save holder keys</button>
          </form></section>
          <section className="card"><div className="card-heading"><span className="card-index">04</span><div><h2>Register entropy relayer</h2><p>Choose the wallet that submits the additional randomness value.</p></div></div><form onSubmit={(event) => { const data = readForm(event); return run(() => transact("setRelayer", [requiredField(data, "address")], "Relayer registration")); }}>
            <label>Relayer wallet address<input name="address" required placeholder="0x…" /></label>
            <button className="button button-primary" disabled={busy}>Register relayer</button>
          </form></section>
        </div>}

        {activeSection === "schedule" && <div className="card-grid">
          <section className="card"><div className="card-heading"><span className="card-index">01</span><div><h2>Configure a shift</h2><p>Set the start and end time for one of the six shifts.</p></div></div><form onSubmit={shiftForm}>
            <label>Shift<select name="shiftId">{Array.from({ length: 6 }, (_, id) => <option value={id} key={id}>Shift {id}</option>)}</select></label>
            <div className="form-row"><label>Start time<input name="start" type="datetime-local" required /></label><label>End time<input name="end" type="datetime-local" required /></label></div>
            <button className="button button-primary" disabled={busy}>Save shift</button>
          </form></section>
          <section className="card"><div className="card-heading"><span className="card-index">02</span><div><h2>Randomness deadlines</h2><p>Set the commit, reveal, and entropy deadlines in order.</p></div></div><form onSubmit={randomnessForm}>
            <label>Committee commit deadline<input name="commit" type="datetime-local" required /></label>
            <label>Committee reveal deadline<input name="reveal" type="datetime-local" required /></label>
            <label>Relayer entropy deadline<input name="anu" type="datetime-local" required /></label>
            <button className="button button-primary" disabled={busy}>Save deadlines</button>
          </form></section>
          <aside className="info-card"><strong>Key release window</strong><p>Each center may request its shares from 15 minutes before its shift starts until 30 minutes after the start time.</p></aside>
        </div>}

        {activeSection === "centers" && <div className="card-grid">
          <section className="card"><div className="card-heading"><span className="card-index">01</span><div><h2>Register center</h2><p>Assign a center wallet and its share-encryption public key to a shift.</p></div></div><form onSubmit={centerForm}>
            <label>Center wallet address<input name="address" required placeholder="0x…" /></label>
            <label>Assigned shift<select name="shiftId">{Array.from({ length: 6 }, (_, id) => <option value={id} key={id}>Shift {id}</option>)}</select></label>
            <label>Center X25519 public key<input name="publicKey" required placeholder="0x… · 32-byte public key" /></label>
            <button className="button button-primary" disabled={busy}>Register center</button>
          </form></section>
          <section className="card"><div className="card-heading"><span className="card-index">02</span><div><h2>Revoke center access</h2><p>Revoked centers can no longer request shares.</p></div></div><form onSubmit={(event) => { const data = readForm(event); return run(() => transact("revokeCenter", [requiredField(data, "address")], "Center access revocation")); }}>
            <label>Center wallet address<input name="address" required placeholder="0x…" /></label>
            <button className="button button-danger" disabled={busy}>Revoke access</button>
          </form></section>
          <section className="card"><div className="card-heading"><span className="card-index">03</span><div><h2>Reschedule a shift</h2><p>Available before its release window opens and before keys are requested.</p></div></div><form onSubmit={rescheduleForm}>
            <label>Shift<select name="shiftId">{Array.from({ length: 6 }, (_, id) => <option value={id} key={id}>Shift {id}</option>)}</select></label>
            <div className="form-row"><label>New start<input name="start" type="datetime-local" required /></label><label>New end<input name="end" type="datetime-local" required /></label></div>
            <button className="button button-outline" disabled={busy}>Reschedule shift</button>
          </form></section>
        </div>}

        {activeSection === "lifecycle" && <div className="lifecycle-list">
          <LifecycleAction number="01" title="Open submissions" detail="Allow registered submitters to upload and commit their question batches." button="Open submissions" disabled={busy || network?.phase !== "Setup"} onClick={() => void run(() => confirmAndTransact("Open submissions? Submitters will be able to commit their question batches.", "openSubmissions", "Open submissions"))} />
          <LifecycleAction number="02" title="Close submissions" detail="Close after all 450 questions have been committed." button="Close submissions" disabled={busy || network?.phase !== "Submission" || (network?.totalSubmissions ?? 0) !== 450} onClick={() => void run(() => confirmAndTransact("Close submissions? No more question batches will be accepted.", "closeSubmissions", "Close submissions"))} />
          <LifecycleAction number="03" title="Generate shift sets" detail="Use committee reveals and relayer entropy to create the six 75-question sets." button="Generate shift sets" disabled={busy || network?.phase !== "Randomness"} onClick={() => void run(() => confirmAndTransact("Generate all six shift sets now?", "generateSets", "Generate shift sets"))} />
          <LifecycleAction number="04" title="Finalize exam" detail="Close the exam after the final shift ends and allow the audit workflow to proceed." button="Finalize exam" danger disabled={busy || network?.phase !== "Generated"} onClick={() => void run(() => confirmAndTransact("Finalize this exam? This action cannot be undone.", "finalizeExam", "Finalize exam"))} />
        </div>}
      </main>
    </div>}
  </div>;
}

function nextStepTitle(phase: string): string {
  switch (phase) {
    case "Setup": return "Complete registrations and configuration";
    case "Submission": return "Collect all question batches";
    case "Randomness": return "Complete randomness and generate sets";
    case "Generated": return "Prepare centers for their shifts";
    case "Closed": return "Exam finalized";
    default: return "Review exam status";
  }
}

function sectionDescription(section: Section): string {
  switch (section) {
    case "registration": return "Register the people and public keys needed for this exam.";
    case "schedule": return "Set shift times and randomness deadlines before opening submissions.";
    case "centers": return "Assign center wallets to shifts and manage access.";
    case "lifecycle": return "Advance the exam only when each phase is complete.";
    default: return "Review and manage the examination.";
  }
}

function Metric({ label, value, detail, progress }: { label: string; value: string; detail: string; progress: number }) {
  const percent = Math.max(0, Math.min(100, progress * 100));
  return <article className="metric-card"><span className="metric-label">{label}</span><strong className="metric-value">{value}</strong><span className="metric-detail">{detail}</span><span className="metric-bar"><i style={{ width: `${percent}%` }} /></span></article>;
}

function LifecycleAction({ number, title, detail, button, disabled, danger, onClick }: { number: string; title: string; detail: string; button: string; disabled: boolean; danger?: boolean; onClick: () => void }) {
  return <section className="lifecycle-action"><span className="card-index">{number}</span><div className="lifecycle-copy"><h2>{title}</h2><p>{detail}</p></div><button className={`button ${danger ? "button-danger" : "button-primary"}`} disabled={disabled} onClick={onClick}>{button}</button></section>;
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><AdminApp /></React.StrictMode>);
