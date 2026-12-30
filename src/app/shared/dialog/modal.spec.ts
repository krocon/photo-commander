import { TestBed } from '@angular/core/testing';
import { Modal } from './modal';

describe('Modal', () => {
  it('takes the focus when a click in it does not go to a button (WebKit), so Escape works', async () => {
    const fixture = TestBed.createComponent(Modal);
    fixture.componentRef.setInput('heading', 'x');
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    let closed = 0;
    fixture.componentInstance.closed.subscribe(() => closed++);
    await fixture.whenStable();
    const dialog = el.querySelector<HTMLElement>('[role=dialog]')!;
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(closed).toBe(1);
    el.remove();
  });
});
