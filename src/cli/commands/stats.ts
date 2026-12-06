import { resolve } from 'node:path';
import { formatVerityStatsText, VerityTelemetry } from '../../core/telemetry/telemetry';

export interface StatsCommandOptions {
  rootDir?: string;
  days?: number;
  json?: boolean;
}

export function runStatsCommand(options: StatsCommandOptions = {}): void {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const summary = VerityTelemetry.summarizeEcosystem(rootDir, {
    days: options.days,
  });
  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(formatVerityStatsText(summary));
  }
}
