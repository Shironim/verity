import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

export interface InitOptions {
  cwd?: string;
  yes?: boolean;
  skills?: boolean;
}

export async function runInitCommand(options: InitOptions = {}): Promise<{
  contractsDirectoryCreated: boolean;
  featureTemplateCreated: boolean;
  instructionsInstalled: boolean;
  skillsInstalled: boolean;
  gitignoreUpdated: boolean;
}> {
  const rootDir = resolve(options.cwd || process.cwd());
  const templatesDir = [
    resolve(import.meta.dir, '../templates'),
    resolve(import.meta.dir, 'templates'),
    resolve(import.meta.dir, '../../../templates'),
  ].find((candidate) =>
    existsSync(join(candidate, 'instructions.md')) &&
    existsSync(join(candidate, 'contracts/feature-template.md')) &&
    existsSync(join(candidate, 'skills/feature-contract/SKILL.md'))
  );
  if (!templatesDir) throw new Error('Verity templates are missing from the package.');

  let contractsDirectoryCreated = false;
  let featureTemplateCreated = false;
  let instructionsInstalled = false;
  let skillsInstalled = false;
  let gitignoreUpdated = false;

  const contractsDir = join(rootDir, '.verity/contracts');
  if (!existsSync(contractsDir)) {
    mkdirSync(contractsDir, { recursive: true });
    contractsDirectoryCreated = true;
  }
  const contractTemplateSource = join(templatesDir, 'contracts/feature-template.md');
  const contractTemplateTarget = join(contractsDir, 'feature-template.md');
  if (existsSync(contractTemplateSource) && !existsSync(contractTemplateTarget)) {
    writeFileSync(contractTemplateTarget, readFileSync(contractTemplateSource, 'utf8'), 'utf8');
    featureTemplateCreated = true;
  }

  const instructionsTarget = join(rootDir, 'AGENTS.md');
  const templateInstructionsPath = join(templatesDir, 'instructions.md');

  if (existsSync(templateInstructionsPath)) {
    const templateContent = readFileSync(templateInstructionsPath, 'utf8');
    if (!existsSync(instructionsTarget)) {
      writeFileSync(instructionsTarget, templateContent, 'utf8');
      instructionsInstalled = true;
    } else {
      const existing = readFileSync(instructionsTarget, 'utf8');
      if (!existing.includes('Verity')) {
        writeFileSync(instructionsTarget, `${existing}\n\n---\n\n${templateContent}`, 'utf8');
        instructionsInstalled = true;
      }
    }
  }

  const installSkills = options.skills || options.yes;
  const agentSkillsDir = join(rootDir, '.agents/skills');
  const templateSkillsDir = join(templatesDir, 'skills');

  if (installSkills && existsSync(templateSkillsDir)) {
    const skillsToCopy = ['feature-contract'];
    for (const skillName of skillsToCopy) {
      const skillSrcDir = join(templateSkillsDir, skillName);
      const skillDestDir = join(agentSkillsDir, skillName);
      if (existsSync(skillSrcDir)) {
        mkdirSync(skillDestDir, { recursive: true });
        const skillFileSrc = join(skillSrcDir, 'SKILL.md');
        const skillFileDest = join(skillDestDir, 'SKILL.md');
        if (existsSync(skillFileSrc) && !existsSync(skillFileDest)) {
          writeFileSync(skillFileDest, readFileSync(skillFileSrc, 'utf8'), 'utf8');
        }
      }
    }
    skillsInstalled = true;
  }

  const gitignorePath = join(rootDir, '.gitignore');
  const requiredIgnores = ['.agents/', '.verity/runs/'];

  if (existsSync(gitignorePath)) {
    const content = readFileSync(gitignorePath, 'utf8');
    const lines = content.split('\n');
    const missing = requiredIgnores.filter(
      rule => !lines.some(l => l.trim() === rule || l.trim() === rule.replace(/\/$/, ''))
    );
    if (missing.length > 0) {
      const separator = content.endsWith('\n') || content.length === 0 ? '' : '\n';
      writeFileSync(gitignorePath, `${content}${separator}${missing.join('\n')}\n`, 'utf8');
      gitignoreUpdated = true;
    }
  } else {
    writeFileSync(gitignorePath, `${requiredIgnores.join('\n')}\n`, 'utf8');
    gitignoreUpdated = true;
  }

  return {
    contractsDirectoryCreated,
    featureTemplateCreated,
    instructionsInstalled,
    skillsInstalled,
    gitignoreUpdated,
  };
}
