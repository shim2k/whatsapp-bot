import { mkdir, readFile, writeFile, appendFile } from "fs/promises";
import { join } from "path";

export class MemoryStore {
  private readonly dir: string;
  private initialized = false;

  constructor(memoryDir: string) {
    this.dir = memoryDir;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.dir, { recursive: true });
    this.initialized = true;
  }

  async load(groupId: string): Promise<string> {
    await this.init();
    try {
      return await readFile(this.filePath(groupId), "utf-8");
    } catch {
      return "";
    }
  }

  async save(groupId: string, content: string): Promise<void> {
    await this.init();
    await writeFile(this.filePath(groupId), content, "utf-8");
  }

  async loadNotes(groupId: string): Promise<string> {
    await this.init();
    try {
      return await readFile(this.notesPath(groupId), "utf-8");
    } catch {
      return "";
    }
  }

  async appendNote(groupId: string, note: string): Promise<void> {
    await this.init();
    const timestamp = new Date().toLocaleString("he-IL");
    await appendFile(this.notesPath(groupId), `- [${timestamp}] ${note}\n`, "utf-8");
  }

  private filePath(groupId: string): string {
    // Sanitize groupId for filesystem (replace @ and other special chars)
    const safe = groupId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return join(this.dir, `${safe}.md`);
  }

  private notesPath(groupId: string): string {
    const safe = groupId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return join(this.dir, `${safe}_notes.md`);
  }
}
