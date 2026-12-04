import { renderDossierMarkdown } from '../../core/dossier';
import { getRunDossier } from '../../core/verification';

export async function runDossierCommand(options: {
  rootDir?: string;
  runId?: string;
  json?: boolean;
}): Promise<void> {
  const result = await getRunDossier({
    rootDir: options.rootDir,
    runId: options.runId,
  });
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderDossierMarkdown(result.run, { currentDiffFingerprint: result.current_diff_fingerprint }));
  }
  process.exitCode = result.run.gate.verification === 'FAIL'
    ? 1
    : result.run.gate.gate === 'ALLOW' && !result.stale
      ? 0
      : 2;
}
