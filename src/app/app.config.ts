import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { AboutApi, BackendAboutApi } from './core/about/about-api';
import { BackendLibraryApi, LibraryApi } from './core/library/library-api';
import { BackendImagesApi, ImagesApi } from './core/photos/images-api';
import { BackendPhotosApi, PhotosApi } from './core/photos/photos-api';
import { BackendProofingApi, ProofingApi } from './core/proofing/proofing-api';
import { BackendSettingsApi, SettingsApi } from './core/settings/settings-api';
import { BackendSidecarApi, SidecarApi } from './core/sidecar/sidecar-api';

/**
 * Zoneless (Angular default, no zone.js). Every backend facade is bound here; tests replace them
 * with the fakes from `src/testing/`. The same facades serve the desktop app and the browser:
 * `core/backend/` picks the transport.
 */
export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    { provide: LibraryApi, useClass: BackendLibraryApi },
    { provide: PhotosApi, useClass: BackendPhotosApi },
    { provide: ImagesApi, useClass: BackendImagesApi },
    { provide: SettingsApi, useClass: BackendSettingsApi },
    { provide: SidecarApi, useClass: BackendSidecarApi },
    { provide: ProofingApi, useClass: BackendProofingApi },
    { provide: AboutApi, useClass: BackendAboutApi },
  ],
};
