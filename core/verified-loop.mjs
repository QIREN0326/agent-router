// R1 · verified 回路（M1，小件）。
// Derived from ruflo@2d4180f plugins/ruflo-mods/hooks/loop/verifier.ts + loop/taint.ts (MIT); rewritten for Alma.
//
// 机制：标签只认 verifier 的**退出码**这一件事——模型的措辞、自评、报告都不作数。
//   exit 0 → verified；非 0 → taint（失败也要落账，但不得回灌）；缺证据 → unknown。
// 附加（taint.ts）：一轮里改测试 / 改验证器配置 / 收窄验证范围，都算 taint 信号；
//   带 taint 的 verified 记录**可以**记账，但**不进**训练/记忆（本文件只立门，不回灌：Alma 记忆写入点 M3+ 才接）。
//
// 门默认 fail-closed：taint / unknown 一律拒写；只有显式 'warn' 档才放行并留痕（降级状态须落 ledger）。

export const LABELS = Object.freeze(['verified', 'taint', 'unknown']);

/** 一轮内可识别的 taint 信号（与上游三类对齐）。 */
export const TAINTS = Object.freeze(['edited-tests', 'edited-verifier-config', 'narrowed-verifier']);

/** 只有这些退出码算「验证通过」。 */
const EXIT_OK = 0;

const exitOf = evidence => {
  const raw = evidence && typeof evidence === 'object' ? evidence.exitCode ?? evidence.exit_code ?? null : null;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
};

const verifierOf = evidence => {
  const raw = evidence && typeof evidence === 'object' ? evidence.verifier ?? evidence.command ?? null : null;
  const text = raw === null || raw === undefined ? '' : String(raw).trim();
  return text || null;
};

/**
 * 退出码 → 标签（确定性判定，纯函数）。
 * @param {{exitCode?: number|string|null, verifier?: string|null, taints?: string[]}} evidence
 * @returns {{label: 'verified'|'taint'|'unknown', trainable: boolean, reason: string, taints: string[], exitCode: number|null, verifier: string|null}}
 */
export function labelFromEvidence(evidence = {}) {
  const exitCode = exitOf(evidence);
  const verifier = verifierOf(evidence);
  const rawTaints = Array.isArray(evidence?.taints) ? evidence.taints : [];
  const taints = [...new Set(rawTaints.map(t => String(t).trim()).filter(t => TAINTS.includes(t)))];

  // 缺证据：没有 verifier 命令，或没有退出码 → unknown（既不算过，也不算失败）
  if (!verifier || exitCode === null) {
    return {
      label: 'unknown',
      trainable: false,
      reason: verifier ? 'no-exit-code' : 'no-verifier-evidence',
      taints,
      exitCode,
      verifier
    };
  }
  if (exitCode !== EXIT_OK) {
    return { label: 'taint', trainable: false, reason: `verifier-exit-${exitCode}`, taints, exitCode, verifier };
  }
  // 退出码 0：结果词是 verified，但带 taint 信号的一轮不可回灌
  return {
    label: 'verified',
    trainable: taints.length === 0,
    reason: taints.length ? `verified-with-taint:${taints.join('+')}` : 'verifier-exit-0',
    taints,
    exitCode,
    verifier
  };
}

/**
 * 回灌门禁（记忆 / 训练写入点前置）。fail-closed：只有 trainable 才放行。
 * @param {{label?: string, trainable?: boolean}|string} labelOrRecord
 * @param {{mode?: 'enforce'|'warn'}} opts
 */
export function memoryWriteGate(labelOrRecord, { mode = 'enforce' } = {}) {
  const record = typeof labelOrRecord === 'string'
    ? { label: labelOrRecord, trainable: labelOrRecord === 'verified' }
    : (labelOrRecord || {});
  const label = LABELS.includes(record.label) ? record.label : 'unknown';
  const trainable = record.trainable === undefined ? label === 'verified' : !!record.trainable;
  if (trainable) return { ok: true, mode, label, trainable: true };
  const reason = label === 'verified' ? 'tainted-verified' : `${label}-never-fed-back`;
  if (mode === 'warn') return { ok: true, mode, degraded: true, label, trainable: false, reason };
  return {
    ok: false,
    mode,
    label,
    trainable: false,
    reason,
    error: `memory write rejected: ${reason}（只有 verified 且无 taint 的记录可回灌）`
  };
}

/** 退出码直接判标签（供执行器/收割回调的便捷入口）。 */
export function labelFromExit(exitCode, { verifier = 'verification_command', taints = [] } = {}) {
  return labelFromEvidence({ exitCode, verifier, taints });
}
