import { Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { OS, Os } from '../app/core/actions/platform';
import { AboutApi } from '../app/core/about/about-api';
import { Host, HOST } from '../app/core/backend/host';
import { LibraryApi } from '../app/core/library/library-api';
import { FsError } from '../app/core/errors/fs-error';
import { KeymapApi, KeymapOverrides, MenuApi, MenuSpec } from '../app/core/menu/menu-api';
import { ImagesApi } from '../app/core/photos/images-api';
import { PhotosApi } from '../app/core/photos/photos-api';
import { PhotoEntry } from '../app/core/photos/photos.models';
import { ProofingApi } from '../app/core/proofing/proofing-api';
import { DEVICE_STORE } from '../app/core/settings/device-store';
import { SettingsApi } from '../app/core/settings/settings-api';
import { SidecarApi } from '../app/core/sidecar/sidecar-api';
import { LibraryStore } from '../app/features/library/library.store';
import { FakeLibraryApi } from './fake-library-api';
import { FakeImagesApi, FakePhotosApi } from './fake-photos-api';
import { FakeProofingApi } from './fake-proofing-api';
import { FakeSettingsApi } from './fake-settings-api';
import { FakeSidecarApi } from './fake-sidecar-api';

export class FakeMenuApi extends MenuApi {
  readonly specs: MenuSpec[] = [];
  /** A click in the native menu. */
  click: (id: string) => void = () => undefined;
  quits = 0;

  setAppMenu(spec: MenuSpec): Promise<void> {
    this.specs.push(spec);
    return Promise.resolve();
  }

  onAction(fn: (id: string) => void): Promise<() => void> {
    this.click = fn;
    return Promise.resolve(() => undefined);
  }

  quit(): Promise<void> {
    this.quits++;
    return Promise.resolve();
  }
}

/** `keymap.json` in memory. */
export class FakeKeymapApi extends KeymapApi {
  bindings: Record<string, string[]> = {};
  warning: KeymapOverrides['warning'] = null;
  failLoad: FsError | null = null;
  failSave: FsError | null = null;
  readonly saved: Record<string, string[]>[] = [];

  loadOverrides(): Promise<KeymapOverrides> {
    if (this.failLoad) return Promise.reject(this.failLoad);
    return Promise.resolve({ bindings: this.bindings, warning: this.warning });
  }

  saveOverrides(bindings: Record<string, string[]>): Promise<void> {
    if (this.failSave) return Promise.reject(this.failSave);
    this.saved.push(bindings);
    this.bindings = bindings;
    return Promise.resolve();
  }
}

/** Every backend facade as a fake; nothing is kept between tests. */
export function fakes(
  options: { host?: Host; os?: Os; writable?: boolean; providers?: Provider[] } = {},
) {
  const host = options.host ?? 'web';
  const writable = options.writable ?? host === 'desktop';
  const library = new FakeLibraryApi();
  library.state = {
    ...library.state,
    capabilities: { writable, canPick: false, canExportToFolder: writable },
  };
  const photos = new FakePhotosApi();
  const settings = new FakeSettingsApi();
  const sidecar = new FakeSidecarApi();
  const proofing = new FakeProofingApi();
  const menu = new FakeMenuApi();
  const keymap = new FakeKeymapApi();
  TestBed.configureTestingModule({
    providers: [
      { provide: HOST, useValue: host },
      { provide: OS, useValue: options.os ?? 'other' },
      { provide: DEVICE_STORE, useValue: null },
      { provide: LibraryApi, useValue: library },
      { provide: PhotosApi, useValue: photos },
      { provide: ImagesApi, useClass: FakeImagesApi },
      { provide: SettingsApi, useValue: settings },
      { provide: SidecarApi, useValue: sidecar },
      { provide: ProofingApi, useValue: proofing },
      { provide: MenuApi, useValue: menu },
      {
        provide: AboutApi,
        useValue: { appInfo: () => Promise.resolve({ name: '', version: '0', os: '', arch: '' }) },
      },
      { provide: KeymapApi, useValue: keymap },
      ...(options.providers ?? []),
    ],
  });
  return { library, photos, settings, sidecar, menu, keymap };
}

/** Opens `path` with these photos, as after a finished scan. */
export async function openWith(
  api: FakePhotosApi,
  photos: PhotoEntry[],
  path = '/photos',
): Promise<void> {
  const sidecar = TestBed.inject(SidecarApi);
  if (sidecar instanceof FakeSidecarApi) sidecar.seed(photos);
  await TestBed.inject(LibraryStore).open(path);
  api.last.finish(photos);
  TestBed.tick();
}

export const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
