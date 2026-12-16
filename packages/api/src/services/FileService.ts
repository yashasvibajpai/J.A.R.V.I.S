import { writeFileSync, readFileSync, readdirSync, statSync, mkdirSync, existsSync } from 'fs';
import { resolve, dirname, basename, extname, isAbsolute, relative } from 'path';
import { homedir } from 'os';
import { PdfService, type PdfOptions } from './PdfService.js';

export interface FileWriteResult {
  path: string;
  filename: string;
  size: number;
  type: 'markdown' | 'pdf' | 'text' | 'code';
}

/**
 * FileService — Native Document & File Operations for JARVIS
 *
 * Provides capabilities to:
 * - Create and save Markdown documents (.md)
 * - Generate professional PDF documents (.pdf) from text or markdown
 * - Read and inspect files
 * - Save directly to Downloads folder (never polluting repo directories) or Obsidian Vault
 */
export class FileService {
  private pdfService: PdfService;
  private defaultDocDir: string;
  private obsidianVaultPath?: string;

  constructor(defaultDocDir?: string) {
    this.pdfService = new PdfService();
    // Default destination is strictly the user's Downloads directory (~/Downloads)
    // to prevent cluttering or polluting repository workspace folders.
    this.defaultDocDir = defaultDocDir || resolve(homedir(), 'Downloads');
    this.obsidianVaultPath = process.env.OBSIDIAN_VAULT_PATH;
  }

  private isWithinBase(baseDir: string, targetPath: string): boolean {
    const rel = relative(resolve(baseDir), resolve(targetPath));
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  }

  private allowedReadRoots(): string[] {
    return [
      resolve(this.defaultDocDir),
      resolve(process.cwd()),
      ...(this.obsidianVaultPath ? [resolve(this.obsidianVaultPath)] : []),
    ];
  }

  private assertWithinAllowedRoots(targetPath: string): string {
    const resolved = resolve(targetPath);
    if (!this.allowedReadRoots().some((root) => this.isWithinBase(root, resolved))) {
      throw new Error(`Access denied: path "${targetPath}" is outside allowed directories.`);
    }
    return resolved;
  }

  /**
   * Resolves target destination file path within allowed directories.
   */
  private resolveTargetFile(filename: string, targetDir?: string): string {
    if (targetDir) {
      const resolved = resolve(targetDir, basename(filename));
      if (!this.isWithinBase(targetDir, resolved)) {
        throw new Error(`Path "${filename}" escapes target directory.`);
      }
      return resolved;
    }

    if (isAbsolute(filename)) {
      const resolvedAbs = resolve(filename);
      if (
        this.isWithinBase(this.defaultDocDir, resolvedAbs) ||
        (this.obsidianVaultPath && this.isWithinBase(this.obsidianVaultPath, resolvedAbs))
      ) {
        return resolvedAbs;
      }
      return resolve(this.defaultDocDir, basename(filename));
    }

    // Strip leading "documents/", "./documents/", or "./"
    const cleaned = filename
      .replace(/^(\.\/)?documents[\\/]/, '')
      .replace(/^(\.\/)+/, '');

    const resolved = resolve(this.defaultDocDir, cleaned);
    if (!this.isWithinBase(this.defaultDocDir, resolved)) {
      throw new Error(`Path "${filename}" escapes documents directory.`);
    }
    return resolved;
  }

  /**
   * Save a markdown document to disk (defaults to ~/Downloads).
   */
  async createMarkdown(filename: string, content: string, targetDir?: string): Promise<FileWriteResult> {
    const cleanName = filename.endsWith('.md') ? filename : `${filename}.md`;
    const fullPath = this.resolveTargetFile(cleanName, targetDir);

    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf-8');

    const stats = statSync(fullPath);
    return {
      path: fullPath,
      filename: basename(fullPath),
      size: stats.size,
      type: 'markdown',
    };
  }

  /**
   * Generate and save a formatted PDF document from markdown or text (defaults to ~/Downloads).
   */
  async createPdf(
    filename: string,
    markdownContent: string,
    targetDir?: string,
    title?: string,
    theme?: PdfOptions['theme'],
  ): Promise<FileWriteResult> {
    const cleanName = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
    const fullPath = this.resolveTargetFile(cleanName, targetDir);

    const docTitle = title || basename(cleanName, '.pdf').replace(/[-_]/g, ' ');
    await this.pdfService.markdownToPdf(markdownContent, fullPath, { title: docTitle, theme });

    const stats = statSync(fullPath);
    return {
      path: fullPath,
      filename: basename(fullPath),
      size: stats.size,
      type: 'pdf',
    };
  }

  /**
   * Write any text or code file (defaults to ~/Downloads).
   */
  async writeFile(filePath: string, content: string): Promise<FileWriteResult> {
    const fullPath = this.resolveTargetFile(filePath);
    const ext = extname(fullPath).toLowerCase();
    if (ext === '.pdf') {
      return this.createPdf(basename(fullPath), content, dirname(fullPath));
    }
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf-8');

    const stats = statSync(fullPath);
    const type = ext === '.md' ? 'markdown' : 'text';

    return {
      path: fullPath,
      filename: basename(fullPath),
      size: stats.size,
      type,
    };
  }

  /**
   * Save a note directly into the user's Obsidian Vault if configured.
   */
  async saveToObsidian(filename: string, content: string, subfolder = ''): Promise<FileWriteResult> {
    if (!this.obsidianVaultPath || !existsSync(this.obsidianVaultPath)) {
      throw new Error('Obsidian Vault path is not configured or does not exist on disk.');
    }

    const targetDir = subfolder
      ? resolve(this.obsidianVaultPath, subfolder)
      : this.obsidianVaultPath;
    if (!this.isWithinBase(this.obsidianVaultPath, targetDir)) {
      throw new Error(`Subfolder "${subfolder}" escapes Obsidian Vault.`);
    }

    return this.createMarkdown(filename, content, targetDir);
  }

  /**
   * Read file content (restricted to allowed roots).
   */
  readFile(filePath: string): string {
    const candidates = isAbsolute(filePath)
      ? [filePath]
      : [
          this.resolveTargetFile(filePath),
          resolve(process.cwd(), filePath),
        ];

    for (const candidate of candidates) {
      const safePath = this.assertWithinAllowedRoots(candidate);
      if (existsSync(safePath)) {
        return readFileSync(safePath, 'utf-8');
      }
    }
    throw new Error(`File does not exist: ${filePath}`);
  }

  /**
   * List files in a directory (defaults to ~/Downloads, restricted to allowed roots).
   */
  listFiles(dirPath?: string): Array<{ name: string; isDirectory: boolean; size: number }> {
    const rawTarget = dirPath
      ? (dirPath === 'documents' || dirPath === './documents' ? this.defaultDocDir : resolve(process.cwd(), dirPath))
      : this.defaultDocDir;
    const target = this.assertWithinAllowedRoots(rawTarget);

    if (!existsSync(target)) {
      return [];
    }

    const entries = readdirSync(target, { withFileTypes: true });
    return entries.map((entry) => {
      const entryPath = resolve(target, entry.name);
      let size = 0;
      try {
        if (!entry.isDirectory()) {
          size = statSync(entryPath).size;
        }
      } catch {}

      return {
        name: entry.name,
        isDirectory: entry.isDirectory(),
        size,
      };
    });
  }
}
