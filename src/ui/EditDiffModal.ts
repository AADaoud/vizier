import { App, Modal } from 'obsidian';
import { lineDiff } from '../utils/diff';

/** Shows a proposed note change as a line diff; resolves true only on Apply. */
class EditDiffModal extends Modal {
	private done = false;

	constructor(
		app: App,
		private noteName: string,
		private before: string,
		private after: string,
		private resolve: (ok: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h3', { text: `Apply this change to ${this.noteName}?` });
		const pre = contentEl.createEl('pre', { cls: 'vizier-diff' });
		for (const line of lineDiff(this.before, this.after)) {
			pre.createEl('div', {
				text: `${line.op} ${line.text}`,
				cls: line.op === '+' ? 'vizier-diff-add' : line.op === '-' ? 'vizier-diff-del' : 'vizier-diff-same',
			});
		}
		const row = contentEl.createDiv({ cls: 'ai-prompt-modal-buttons' });
		const apply = row.createEl('button', { text: 'Apply', cls: 'mod-cta' });
		apply.onclick = () => this.finish(true);
		const cancel = row.createEl('button', { text: 'Cancel' });
		cancel.onclick = () => this.finish(false);
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.done) { this.done = true; this.resolve(false); }
	}

	private finish(ok: boolean): void {
		this.done = true;
		this.resolve(ok);
		this.close();
	}
}

export function confirmEditModal(app: App, noteName: string, before: string, after: string): Promise<boolean> {
	return new Promise(resolve => new EditDiffModal(app, noteName, before, after, resolve).open());
}
