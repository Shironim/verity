import { renderDossierMarkdown, renderPrDossierMarkdown } from '../../core/dossier';
import { getRunDossier } from '../../core/verification';

export async function runDossierCommand(options: {
  rootDir?: string;
  runId?: string;
  json?: boolean;
  format?: 'markdown' | 'pr-markdown' | 'json';
}): Promise<void> {
  const result = await getRunDossier({
    rootDir: options.rootDir,
    runId: options.runId,
  });
  const format = options.json ? 'json' : (options.format ?? 'markdown');
  if (format === 'json') {
    console.log(JSON.stringify(result, null, 2));
  } else if (format === 'pr-markdown') {
    console.log(renderPrDossierMarkdown(result.run, { currentDiffFingerprint: result.current_diff_fingerprint }));
  } else {
    console.log(renderDossierMarkdown(result.run, { currentDiffFingerprint: result.current_diff_fingerprint }));
  }
  process.exitCode = result.run.gate.verification === 'FAIL'
    ? 1
    : result.run.gate.gate === 'ALLOW' && !result.stale
      ? 0
      : 2;
}
