import { copyText } from '../../core/clipboard';
import { NoticeService } from '../../shared/notices';
import { SHELL_TEXTS } from './shell-texts';

/** Copies where a photo or a folder lies and says whether it worked. */
export async function copyAndTell(
  location: string,
  doc: Document,
  notices: NoticeService,
): Promise<void> {
  if (await copyText(location, doc)) notices.show(SHELL_TEXTS.copied);
  else notices.show(SHELL_TEXTS.notCopied, 'error');
}
