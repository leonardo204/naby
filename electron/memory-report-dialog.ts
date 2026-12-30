// electron/memory-report-dialog.ts
//
// The menu half of the memory report: ask, write, show the file. Everything
// that decides WHAT is written lives in memory-report.ts.

import { app, dialog, shell, type BrowserWindow, type MessageBoxOptions } from 'electron';
import { join } from 'node:path';
import { nabyHomeDir } from '../src/runtime/naby-home.js';
import { nabyVersion } from './app-version.js';
import { writeMemoryReport } from './memory-report.js';

let busy = false;

export async function saveMemoryReport(win: BrowserWindow | undefined): Promise<void> {
  if (busy) return;
  busy = true;
  const ko = app.getLocale().toLowerCase().startsWith('ko');
  const ask = (options: MessageBoxOptions) => (win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
  try {
    const { response } = await ask({
      type: 'question',
      buttons: ko ? ['저장', '취소'] : ['Save', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      message: ko ? '메모리 보고서를 저장할까요?' : 'Save a memory report?',
      detail: ko
        ? '저장하는 동안 Naby가 멈춰요. 메모리를 많이 쓰고 있으면 몇 분 걸릴 수 있어요. 실행 중인 작업이 없을 때 저장하고, 끝나면 Naby를 다시 켜 주세요. 저장하느라 늘어난 메모리는 다시 켜야 돌아와요.\n\n파일에는 대화 내용과 키가 들어 있을 수 있어요. 이 컴퓨터에만 저장되니 다른 사람에게 보내지 마세요.'
        : 'Naby freezes while it saves, for up to a few minutes if it is using a lot of memory. Save when nothing is running, and restart Naby afterwards: the memory used for saving is only returned by a restart.\n\nThe file can contain your conversations and keys. It stays on this computer; do not send it to anyone.',
    });
    if (response !== 0) return;
    const result = await writeMemoryReport({
      dir: join(nabyHomeDir(), 'logs'),
      version: nabyVersion(),
      appMetrics: () => app.getAppMetrics(),
    });
    console.log(`[memory-report] saved ${result.reportPath}${result.snapshotError ? ` (no snapshot: ${result.snapshotError})` : ''}`);
    if (result.snapshotError) {
      await ask({
        type: 'warning',
        message: ko ? '사용량만 저장했어요' : 'Only the usage numbers were saved',
        detail: ko ? `상세 기록은 저장하지 못했어요.\n${result.snapshotError}` : `The detailed snapshot could not be saved.\n${result.snapshotError}`,
      });
    }
    shell.showItemInFolder(result.snapshotPath ?? result.reportPath);
  } catch (err) {
    dialog.showErrorBox(
      ko ? '메모리 보고서를 저장하지 못했어요' : 'The memory report could not be saved',
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    busy = false;
  }
}
