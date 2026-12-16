import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  BrowserProvider,
  AbiCoder,
  Contract,
  getAddress,
  keccak256,
  toUtf8Bytes,
} from "ethers";
import {
  canonicalJson,
  encryptQuestion,
  sealShare,
  validatePayload,
  type EncryptedQuestion,
  type QuestionPayload,
} from "@eplps/crypto";
import { createExamManager } from "@eplps/shared";
import "./style.css";

type NetworkInfo = { chainId: number; contract: string };
type StoredArtifact = EncryptedQuestion & { fingerprint: string; encryptedShares: Uint8Array[] };
type InjectedWallet = ConstructorParameters<typeof BrowserProvider>[0] & {
  on?: (event: "accountsChanged", listener: (accounts: string[]) => void) => void;
  removeListener?: (event: "accountsChanged", listener: (accounts: string[]) => void) => void;
};

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, "") ?? "";

let artifactDbPromise: Promise<IDBDatabase> | undefined;
let artifactDbConnection: IDBDatabase | undefined;

function getArtifactDb(): Promise<IDBDatabase> {
  if (artifactDbPromise) return artifactDbPromise;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("eplps-submitter-artifacts-v2", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("artifacts")) db.createObjectStore("artifacts", { keyPath: "fingerprint" });
    };
    request.onsuccess = () => {
      const db = request.result;
      artifactDbConnection = db;
      const forgetConnection = () => {
        if (artifactDbConnection === db) {
          artifactDbConnection = undefined;
          artifactDbPromise = undefined;
        }
      };
      db.onversionchange = () => {
        db.close();
        forgetConnection();
      };
      db.onclose = forgetConnection;
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("Unable to open local encrypted-artifact storage"));
  });
  artifactDbPromise = opening;
  void opening.catch(() => {
    if (artifactDbPromise === opening) artifactDbPromise = undefined;
  });
  return opening;
}

async function dbRequest<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const db = await getArtifactDb();
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction("artifacts", mode);
        const request = action(transaction.objectStore("artifacts"));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("Local artifact storage failed"));
      });
    } catch (error) {
      if (attempt === 0 && error instanceof DOMException && error.name === "InvalidStateError") {
        try { db.close(); } catch { /* The database may already be closed. */ }
        if (artifactDbConnection === db) {
          artifactDbConnection = undefined;
          artifactDbPromise = undefined;
        }
        continue;
      }
      throw error;
    }
  }
  throw new Error("Unable to access local encrypted-artifact storage");
}

function saveArtifact(artifact: StoredArtifact): Promise<IDBValidKey> {
  return dbRequest("readwrite", (store) => store.put(artifact));
}

function findArtifact(fingerprint: string): Promise<StoredArtifact | undefined> {
  return dbRequest("readonly", (store) => store.get(fingerprint));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function statusFromApi(): Promise<NetworkInfo> {
  const response = await fetch(`${API_BASE}/v1/status`);
  if (!response.ok) throw new Error("Could not read network configuration from the API");
  return response.json() as Promise<NetworkInfo>;
}

function SubmitterApp() {
  const [provider, setProvider] = useState<BrowserProvider | null>(null);
  const [contract, setContract] = useState<Contract | null>(null);
  const [account, setAccount] = useState("");
  const [subject, setSubject] = useState<number | null>(null);
  const [entity, setEntity] = useState<number | null>(null);
  const [quotaUsed, setQuotaUsed] = useState(0);
  const [payloads, setPayloads] = useState<QuestionPayload[]>([]);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [reviewConfirmed, setReviewConfirmed] = useState(false);
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("Connect your registered submitter wallet to begin.");
  const [statusKind, setStatusKind] = useState<"info" | "pending" | "success" | "error">("info");

  useEffect(() => {
    const ethereum = (window as Window & { ethereum?: InjectedWallet }).ethereum;
    if (!ethereum?.on) return;
    const handleAccountsChanged = (accounts: string[]) => {
      setProvider(null);
      setContract(null);
      setAccount("");
      setSubject(null);
      setEntity(null);
      setQuotaUsed(0);
      setPayloads([]);
      setPreviewIndex(0);
      setReviewConfirmed(false);
      setFileName("");
      setStatusKind("info");
      setStatus(accounts.length
        ? "Wallet account changed. Connect the selected registered submitter wallet."
        : "Wallet disconnected. Connect a registered submitter wallet to continue.");
    };
    ethereum.on("accountsChanged", handleAccountsChanged);
    return () => ethereum.removeListener?.("accountsChanged", handleAccountsChanged);
  }, []);

  function disconnectWallet(): void {
    setProvider(null);
    setContract(null);
    setAccount("");
    setSubject(null);
    setEntity(null);
    setQuotaUsed(0);
    setPayloads([]);
    setPreviewIndex(0);
    setReviewConfirmed(false);
    setFileName("");
    setStatusKind("info");
    setStatus("Disconnected from this submitter session. Select another wallet in MetaMask, then connect again.");
  }

  async function switchWallet(): Promise<void> {
    const ethereum = (window as Window & { ethereum?: InjectedWallet }).ethereum;
    if (!ethereum) throw new Error("No EVM wallet was found in this browser");
    const browserProvider = new BrowserProvider(ethereum);
    try {
      await browserProvider.send("wallet_revokePermissions", [{ eth_accounts: {} }]);
    } catch {
      // Some injected wallets do not implement permission revocation; request account selection directly.
      await browserProvider.send("wallet_requestPermissions", [{ eth_accounts: {} }]);
    }
    await browserProvider.send("eth_requestAccounts", []);
    await connectWallet();
  }

  async function connectWallet(): Promise<void> {
    const ethereum = (window as Window & { ethereum?: InjectedWallet }).ethereum;
    if (!ethereum) throw new Error("No EVM wallet was found in this browser");
    const browserProvider = new BrowserProvider(ethereum);
    await browserProvider.send("eth_requestAccounts", []);
    const signer = await browserProvider.getSigner();
    const address = getAddress(await signer.getAddress());
    const chain = await browserProvider.getNetwork();
    const network = await statusFromApi();
    if (Number(chain.chainId) !== network.chainId) throw new Error(`Wallet is on chain ${chain.chainId}; expected ${network.chainId}`);
    const readContract = createExamManager(network.contract, browserProvider) as Contract;
    if (!await readContract.getFunction("isSubmitter")(address)) throw new Error("This wallet is not a registered submitter");
    const registeredSubject = Number(await readContract.getFunction("submitterSubject")(address));
    const registeredEntity = Number(await readContract.getFunction("submitterEntity")(address));
    const currentCount = Number(await readContract.getFunction("submitterQuestionCount")(address));
    setProvider(browserProvider);
    setContract(createExamManager(network.contract, signer) as Contract);
    setAccount(address);
    setSubject(registeredSubject);
    setEntity(registeredEntity);
    setQuotaUsed(currentCount);
    setStatus(`Connected as subject ${registeredSubject} · entity ${registeredEntity}.`);
    setStatusKind("success");
  }

  async function loadQuestions(file?: File): Promise<void> {
    if (!file) return;
    setPayloads([]);
    setFileName(file.name);
    setPreviewIndex(0);
    setReviewConfirmed(false);
    const parsed: unknown = JSON.parse(await file.text());
    if (!Array.isArray(parsed) || parsed.length !== 50) throw new Error("Select a JSON array containing exactly 50 questions");
    const validated = parsed.map((payload) => validatePayload(payload));
    if (subject === null) throw new Error("Connect a registered submitter wallet first");
    const expectedSubject = ["P", "C", "M"][subject];
    if (validated.some((payload) => payload.subject !== expectedSubject)) {
      throw new Error(`Every question must match your registered subject (${expectedSubject})`);
    }
    setPayloads(validated);
    setPreviewIndex(0);
    setReviewConfirmed(false);
    setFileName(file.name);
    setStatus("50 questions passed schema validation. Question text remains in this browser until submitted.");
    setStatusKind("success");
  }

async function uploadArtifact(artifact: StoredArtifact, uploadToken: string): Promise<void> {
    const response = await fetch(`${API_BASE}/v1/submitters/${account}/objects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uploadToken,
        objectId: artifact.objectId,
        ciphertextHash: artifact.ciphertextHash,
        dataBase64: bytesToBase64(artifact.blob),
      }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(result.error ?? `Ciphertext upload failed (${response.status})`);
    }
  }

  async function submitBatch(): Promise<void> {
    if (!provider || !contract || subject === null || entity === null) throw new Error("Connect a registered submitter wallet first");
    if (payloads.length !== 50) throw new Error("Load and validate exactly 50 questions first");
    if (!reviewConfirmed) throw new Error("Review the question package and confirm it before submitting");
    setBusy(true);
    setStatusKind("pending");
    try {
      const phase = Number(await contract.getFunction("phase")());
      if (phase !== 1) throw new Error("The exam is not currently accepting submissions");
      const expectedSubject = ["P", "C", "M"][subject];
      if (payloads.some((payload) => payload.subject !== expectedSubject)) {
        throw new Error(`Every question in this file must be for your registered subject (${expectedSubject})`);
      }
      const keyCount = Number(await contract.getFunction("submitterQuestionCount")(account));
      if (keyCount === 50) {
        setQuotaUsed(50);
        setStatus("This submitter's complete 50-question batch is already committed on chain.");
        return;
      }
      if (keyCount !== 0) throw new Error("This wallet has a partial legacy submission. The batch contract requires a fresh deployment or admin recovery.");
      setQuotaUsed(keyCount);
      const chainId = Number((await provider.getNetwork()).chainId);
      const contractAddress = (await contract.getAddress()).toLowerCase();
      const holderPublicKeys = await Promise.all(Array.from({ length: 5 }, async (_, index) =>
        String(await contract.getFunction("keyHolderPublicKeys")(index))));
      const signer = await provider.getSigner(account);
      const artifacts: StoredArtifact[] = [];
      for (let index = 0; index < payloads.length; index += 1) {
        const payload = payloads[index]!;
        const fingerprint = keccak256(toUtf8Bytes(canonicalJson({
          chainId,
          contract: contractAddress,
          submitter: account.toLowerCase(),
          payload,
          batchIndex: index,
        })));
        let artifact = await findArtifact(fingerprint);
        if (!artifact) {
          const encrypted = await encryptQuestion(payload);
          const encryptedShares = await Promise.all(encrypted.keyShares.map((share, shareIndex) =>
            sealShare(holderPublicKeys[shareIndex]!, share.data)));
          artifact = { fingerprint, ...encrypted, encryptedShares };
          await saveArtifact(artifact);
        } else if (!artifact.encryptedShares || artifact.encryptedShares.length !== 5) {
          artifact.encryptedShares = await Promise.all(artifact.keyShares.map((share, shareIndex) =>
            sealShare(holderPublicKeys[shareIndex]!, share.data)));
          await saveArtifact(artifact);
        }
        artifacts.push(artifact);
      }

      const objectIds = artifacts.map((artifact) => artifact.objectId);
      const ciphertextHashes = artifacts.map((artifact) => artifact.ciphertextHash);
      const batchHash = keccak256(AbiCoder.defaultAbiCoder().encode(
        ["bytes16[]", "bytes32[]"],
        [objectIds, ciphertextHashes],
      ));
      const timestamp = Math.floor(Date.now() / 1000);
      const uploadMessage = `EPLPS-UPLOAD-BATCH:${chainId}:${await contract.getAddress()}:${account}:${batchHash}:${timestamp}`;
      const signature = await signer.signMessage(uploadMessage);
      const authorizationResponse = await fetch(`${API_BASE}/v1/submitters/${account}/uploads/authorize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ objectIds, ciphertextHashes, timestamp, signature }),
      });
      if (!authorizationResponse.ok) {
        const result = await authorizationResponse.json().catch(() => ({})) as { error?: string };
        throw new Error(result.error ?? `Batch upload authorization failed (${authorizationResponse.status})`);
      }
      const { uploadToken } = await authorizationResponse.json() as { uploadToken: string };

      for (let index = 0; index < artifacts.length; index += 1) {
        setStatus(`Uploading encrypted question files · ${index + 1} of ${artifacts.length}…`);
        await uploadArtifact(artifacts[index]!, uploadToken);
      }

      setStatus("All encrypted files are stored. Confirm the single 50-question batch transaction in your wallet…");
      const batch = artifacts.map((artifact) => [
        artifact.ciphertextHash,
        artifact.keyShareHashes,
        artifact.plaintextCommitment,
        artifact.objectId,
        artifact.encryptedShares,
      ]);
      const tx = await contract.getFunction("submitQuestions")(batch);
      const receipt = await tx.wait();
      if (!receipt || receipt.status !== 1) throw new Error("The 50-question batch transaction failed");
      const completed = Number(await contract.getFunction("submitterQuestionCount")(account));
      if (completed !== 50) throw new Error(`Batch receipt confirmed but on-chain quota is ${completed}, expected 50`);
      setQuotaUsed(completed);
      setStatus(`Committed all 50 questions in one transaction · ${receipt.hash}`);
      setStatusKind("success");
    } finally {
      setBusy(false);
    }
  }

  async function run(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "The operation failed");
      setStatusKind("error");
    }
  }

  const subjectName = subject === null ? "" : ["Physics", "Chemistry", "Maths"][subject];
  const currentQuestion = payloads[previewIndex];
  const stepStates = [payloads.length === 50, reviewConfirmed, quotaUsed === 50];

  return <div className="submitter-app">
    <header className="portal-topbar">
      <a className="portal-brand" href="#top"><span className="portal-brand-mark">E</span><span><strong>EPLPS</strong><small>Question submission</small></span></a>
      <div className="portal-account">
        {account ? <>
          <div className="portal-account-identity"><span className="portal-account-dot" /><span><small>Connected submitter</small><strong title={account}>{account.slice(0, 8)}…{account.slice(-6)}</strong></span><button className="portal-copy" type="button" onClick={() => void navigator.clipboard.writeText(account).then(() => { setStatus("Wallet address copied."); setStatusKind("success"); }).catch(() => { setStatus("Could not copy wallet address."); setStatusKind("error"); })}>Copy</button></div>
          <button className="portal-button portal-button-outline portal-button-small" type="button" disabled={busy} onClick={() => void run(switchWallet)}>Switch</button>
          <button className="portal-button portal-button-outline portal-button-small" type="button" disabled={busy} onClick={disconnectWallet}>Log out</button>
        </> : <button className="portal-button portal-button-primary" type="button" onClick={() => void run(connectWallet)}>Log in with wallet</button>}
      </div>
    </header>

    {!account ? <main className="portal-login" id="top">
      <section className="portal-login-card"><span className="portal-login-mark">E</span><h1>Submit questions securely</h1><p>Connect the wallet registered to your subject and entity. Review your complete question package before authorizing its upload.</p><button className="portal-button portal-button-primary portal-button-wide" type="button" onClick={() => void run(connectWallet)}>Connect submitter wallet</button><div className={`portal-status portal-status-${statusKind}`} role="status"><i />{status}</div></section>
    </main> : <main className="portal-main" id="top">
      <div className="portal-page-heading"><div><h1>Submit your question batch</h1><p>Review all 50 questions before they are encrypted, uploaded, and committed.</p></div><span className={`submission-progress ${quotaUsed === 50 ? "quota-complete" : ""}`}>{quotaUsed === 50 ? "Batch complete" : `${quotaUsed} of 50 committed`}</span></div>

      <section className="submitter-summary">
        <div><span>Assigned subject</span><strong>{subjectName}</strong></div>
        <div><span>Entity</span><strong>{entity! + 1}</strong></div>
        <div><span>On-chain quota</span><strong>{quotaUsed} / 50</strong></div>
      </section>

      <ol className="portal-stepper" aria-label="Submission steps">{["Select file", "Review questions", "Submit batch"].map((label, index) => <li key={label} className={stepStates[index] ? "step-done" : index === (payloads.length === 50 ? (reviewConfirmed ? 2 : 1) : 0) ? "step-current" : "step-upcoming"}><span>{stepStates[index] ? "✓" : index + 1}</span><strong>{label}</strong></li>)}</ol>

      <div className={`portal-status portal-status-${statusKind}`} role="status"><i />{status}</div>

      {quotaUsed < 50 ? <>
        <section className="portal-panel upload-panel">
          <div className="portal-panel-heading"><span className="portal-step-number">01</span><div><h2>Select question file</h2><p>Choose a JSON array with exactly 50 questions for {subjectName}.</p></div></div>
          <label className="file-drop"><span className="file-drop-icon" aria-hidden="true">↑</span><span><strong>{fileName || "Choose a question file"}</strong><small>{payloads.length === 50 ? "Select another file to replace this package" : "JSON file · 50 single-correct multiple-choice questions"}</small></span><input type="file" accept="application/json,.json" disabled={busy} onChange={(event) => void run(() => loadQuestions(event.target.files?.[0]))} /></label>
          {payloads.length === 50 && <div className="validation-result"><span className="validation-check">✓</span><span><strong>50 questions validated</strong><small>All questions match your registered subject and passed the file checks.</small></span></div>}
        </section>

        {payloads.length === 50 && currentQuestion && <section className="portal-panel review-panel">
          <div className="portal-panel-heading review-heading"><span className="portal-step-number">02</span><div><h2>Review your questions</h2><p>Check each question, its four options, and the marked correct answer.</p></div><span className="review-count">Question {previewIndex + 1} of 50</span></div>
          <div className="question-review-layout">
            <nav className="question-index" aria-label="Question list">{payloads.map((payload, index) => <button type="button" key={index} className={index === previewIndex ? "selected" : ""} onClick={() => setPreviewIndex(index)} aria-label={`Preview question ${index + 1}`} aria-current={index === previewIndex ? "true" : undefined}><span>{String(index + 1).padStart(2, "0")}</span>{payload.text.length > 44 ? `${payload.text.slice(0, 44)}…` : payload.text}</button>)}</nav>
            <article className="question-preview">
              <div className="question-preview-top"><span>QUESTION {String(previewIndex + 1).padStart(2, "0")}</span><span>{subjectName} · Entity {entity! + 1}</span></div>
              <h3>{currentQuestion.text}</h3>
              {currentQuestion.images?.map((image, index) => <img className="preview-image" key={`${image.name}-${index}`} src={`data:${image.mime};base64,${image.dataBase64}`} alt={image.name} />)}
              <ol className="option-list" type="A">{currentQuestion.options.map((option, index) => <li key={index} className={currentQuestion.correct === index ? "correct-option" : ""}><span>{String.fromCharCode(65 + index)}</span><p>{option}</p>{currentQuestion.correct === index && <small>Correct answer</small>}</li>)}</ol>
              <div className="preview-controls"><button className="portal-button portal-button-outline" type="button" disabled={previewIndex === 0} onClick={() => setPreviewIndex((index) => Math.max(0, index - 1))}>← Previous</button><button className="portal-button portal-button-outline" type="button" disabled={previewIndex === payloads.length - 1} onClick={() => setPreviewIndex((index) => Math.min(payloads.length - 1, index + 1))}>Next →</button></div>
            </article>
          </div>
          <label className="review-confirm"><input type="checkbox" checked={reviewConfirmed} onChange={(event) => setReviewConfirmed(event.target.checked)} disabled={busy} /><span>I have reviewed the questions and correct answers in this package.</span></label>
        </section>}

        <section className="portal-panel submit-panel">
          <div className="portal-panel-heading"><span className="portal-step-number">03</span><div><h2>Encrypt and submit</h2><p>After confirmation, this browser encrypts each question, uploads the ciphertexts, and asks your wallet to commit the batch.</p></div></div>
          <div className="submission-summary"><span>Questions in batch<strong>{payloads.length} / 50</strong></span><span>Review confirmed<strong>{reviewConfirmed ? "Yes" : "Not yet"}</strong></span><span>On-chain quota<strong>{quotaUsed} / 50</strong></span></div>
          <button className="portal-button portal-button-primary" disabled={busy || payloads.length !== 50 || !reviewConfirmed || quotaUsed === 50} onClick={() => void run(submitBatch)}>{busy ? "Submitting batch…" : "Encrypt, upload, and submit 50 questions"}</button>
          <p className="submit-footnote">You’ll approve one upload authorization signature, then one batch transaction in your wallet.</p>
        </section>
      </> : <section className="completion-panel"><span className="completion-check">✓</span><div><h2>Your 50-question batch is committed</h2><p>The contract quota is complete for {subjectName}, Entity {entity! + 1}.</p></div></section>}
    </main>}
  </div>;
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><SubmitterApp /></React.StrictMode>);
