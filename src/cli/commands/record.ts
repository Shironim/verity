import { readFileSync } from 'node:fs';
import { AdapterInputError } from '../../core/foundation/adapter-error';
import type { SpectorEvidenceInput } from '../../core/adapters/spector';
import { renderDossierMarkdown } from '../../core/dossier';
import { recordRunEvidence } from '../../core/verification';

export async function runRecordCommand(options: {
  rootDir?: string;
  runId: string;
  spectorJson?: string;
  spectorFile?: string;
  waiverFindingId?: string;
  waiverReason?: string;
  waiverReviewer?: string;
  json?: boolean;
}): Promise<void> {
  let spector: SpectorEvidenceInput | undefined;
  const rawSpector = options.spectorFile
    ? readFileSync(options.spectorFile, 'utf8')
    : options.spectorJson;
  if (rawSpector !== undefined) {
    try {
      spector = JSON.parse(rawSpector) as SpectorEvidenceInput;
    } catch {
      throw new AdapterInputError('Invalid JSON provided for Spector evidence.');
    }
  }

  const hasAnyWaiver = Boolean(options.waiverFindingId || options.waiverReason || options.waiverReviewer);
  let waiver: { finding_id: string; reason: string; reviewer: string } | undefined;
  if (hasAnyWaiver) {
    if (!options.waiverFindingId || !options.waiverReason || !options.waiverReviewer) {
      throw new AdapterInputError('Waiver requires --finding-id, --reason, and --reviewer.');
    }
    waiver = {
      finding_id: options.waiverFindingId,
      reason: options.waiverReason,
      reviewer: options.waiverReviewer,
    };
  }

  const updated = await recordRunEvidence({
    rootDir: options.rootDir,
    runId: options.runId,
    spector,
    waiver,
  });
  if (options.json || !process.stdout.isTTY) {
    console.log(JSON.stringify(updated, null, 2));
  } else {
    console.log(renderDossierMarkdown(updated));
  }
  process.exitCode = updated.gate.verification === 'FAIL'
    ? 1
    : updated.gate.gate === 'ALLOW'
      ? 0
      : 2;
}
