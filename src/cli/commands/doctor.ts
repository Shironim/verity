import { resolve } from 'node:path';
import { formatDoctorReportMarkdown, runDoctor } from '../../core/doctor';

export interface DoctorCommandOptions {
  rootDir?: string;
  strict?: boolean;
  json?: boolean;
}

export async function runDoctorCommand(options: DoctorCommandOptions = {}): Promise<void> {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const report = await runDoctor(rootDir);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReportMarkdown(report));
  }
  if (report.status === 'ERROR' || (options.strict && report.status === 'WARN')) {
    process.exitCode = 1;
  }
}
