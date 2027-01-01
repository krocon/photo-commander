import { vi } from 'vitest';
import { fakeEditHash, FakeSidecarApi } from '../../../testing/fake-sidecar-api';
import { photo, variantPhoto } from '../../../testing/fixtures';
import { BackendSidecarApi } from './sidecar-api';
import { EditOp, EMPTY_TAGS, PhotoSidecar } from './sidecar.models';

function stubFetch(body: unknown) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
    return Promise.resolve(
      new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
    );
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

const exposureOp = (ev: number, extra: Partial<EditOp> = {}): EditOp => ({
  id: 'op-1',
  op: 'exposure',
  enabled: true,
  params: { ev },
  ...extra,
});

const contrastOp = (value: number, extra: Partial<EditOp> = {}): EditOp => ({
  id: 'op-2',
  op: 'contrast',
  enabled: true,
  params: { value },
  ...extra,
});

describe('BackendSidecarApi', () => {
  it('calls get_sidecar and save_sidecar with exact contract payloads', async () => {
    const api = new BackendSidecarApi();
    const reply: PhotoSidecar = {
      source: 'a.jpg',
      variant: null,
      label: null,
      tags: EMPTY_TAGS,
      ops: [exposureOp(0.5)],
      editHash: 'a1b2c3d4e5f6',
      updatedAt: '2027-01-01T10:00:00.000Z',
    };
    const calls = stubFetch(reply);

    expect(await api.getSidecar('scan-1', 'id-a.jpg')).toEqual(reply);
    expect(calls[0]).toEqual({
      url: 'api/get_sidecar',
      body: { scanId: 'scan-1', photoId: 'id-a.jpg' },
    });

    await api.saveSidecar('scan-1', 'id-a.jpg', [exposureOp(0.5)]);
    expect(calls[1]).toEqual({
      url: 'api/save_sidecar',
      body: { scanId: 'scan-1', photoId: 'id-a.jpg', ops: [exposureOp(0.5)] },
    });
    expect('label' in (calls[1].body as Record<string, unknown>)).toBe(false);

    await api.saveSidecar('scan-1', 'id-a.jpg.v01', [exposureOp(0.5)], 'Warm');
    expect(calls[2]).toEqual({
      url: 'api/save_sidecar',
      body: { scanId: 'scan-1', photoId: 'id-a.jpg.v01', ops: [exposureOp(0.5)], label: 'Warm' },
    });

    await api.saveSidecar('scan-1', 'id-a.jpg.v01', [], null);
    expect(calls[3]).toEqual({
      url: 'api/save_sidecar',
      body: { scanId: 'scan-1', photoId: 'id-a.jpg.v01', ops: [], label: null },
    });

    await api.batchApplyOps(
      'scan-1',
      ['id-a.jpg'],
      [{ op: 'exposure', enabled: true, params: { ev: 0.5 } }],
      'replaceTypes',
    );
    expect(calls[4]).toEqual({
      url: 'api/batch_apply_ops',
      body: {
        scanId: 'scan-1',
        photoIds: ['id-a.jpg'],
        ops: [{ op: 'exposure', enabled: true, params: { ev: 0.5 } }],
        mode: 'replaceTypes',
      },
    });

    await api.listPresets();
    expect(calls[5]).toEqual({ url: 'api/list_presets', body: {} });

    await api.savePreset('Warm', [{ op: 'exposure', enabled: true, params: { ev: 0.3 } }]);
    expect(calls[6]).toEqual({
      url: 'api/save_preset',
      body: { name: 'Warm', ops: [{ op: 'exposure', enabled: true, params: { ev: 0.3 } }] },
    });

    await api.deletePreset('warm');
    expect(calls[7]).toEqual({ url: 'api/delete_preset', body: { slug: 'warm' } });

    await api.detectPortraitMasks({
      scanId: 'scan-1',
      photoId: 'id-a.jpg',
      target: 'teeth',
      seeds: [{ x: 0.48, y: 0.42 }],
    });
    expect(calls[8]).toEqual({
      url: 'api/detect_portrait_masks',
      body: {
        request: {
          scanId: 'scan-1',
          photoId: 'id-a.jpg',
          target: 'teeth',
          seeds: [{ x: 0.48, y: 0.42 }],
        },
      },
    });

    await api.applyPortraitProfile({
      scanId: 'scan-1',
      photoIds: ['id-a.jpg'],
      target: 'beautySuite',
      style: 'studio',
      intensity: 65,
    });
    expect(calls[9]).toEqual({
      url: 'api/apply_portrait_profile',
      body: {
        request: {
          scanId: 'scan-1',
          photoIds: ['id-a.jpg'],
          target: 'beautySuite',
          style: 'studio',
          intensity: 65,
        },
      },
    });

    await api.analyzePortraitQuality({
      scanId: 'scan-1',
      photoIds: ['id-a.jpg', 'id-b.jpg'],
    });
    expect(calls[10]).toEqual({
      url: 'api/analyze_portrait_quality',
      body: {
        request: {
          scanId: 'scan-1',
          photoIds: ['id-a.jpg', 'id-b.jpg'],
        },
      },
    });

    await api.applyHeadshotFraming({
      scanId: 'scan-1',
      photoIds: ['id-a.jpg'],
      preset: 'portrait4x5',
      eyeLine: 0.36,
      faceScale: 0.34,
      straighten: true,
      dryRun: false,
    });
    expect(calls[11]).toEqual({
      url: 'api/apply_headshot_framing',
      body: {
        request: {
          scanId: 'scan-1',
          photoIds: ['id-a.jpg'],
          preset: 'portrait4x5',
          eyeLine: 0.36,
          faceScale: 0.34,
          straighten: true,
          dryRun: false,
        },
      },
    });

    await api.matchSeriesLook({
      scanId: 'scan-1',
      referencePhotoId: 'id-a.jpg',
      targetPhotoIds: ['id-b.jpg'],
      matchExposure: true,
      matchWhiteBalance: true,
      strength: 85,
    });
    expect(calls[12]).toEqual({
      url: 'api/match_series_look',
      body: {
        request: {
          scanId: 'scan-1',
          referencePhotoId: 'id-a.jpg',
          targetPhotoIds: ['id-b.jpg'],
          matchExposure: true,
          matchWhiteBalance: true,
          strength: 85,
        },
      },
    });

    await api.listExportProfiles();
    expect(calls[13]).toEqual({ url: 'api/list_export_profiles', body: {} });

    await api.saveExportProfile({
      name: 'Client Web',
      format: 'jpeg',
      quality: 85,
      maxSide: 2048,
      colorSpace: 'srgb',
      keepExif: false,
      outputSharpen: 25,
    });
    expect(calls[14]).toEqual({
      url: 'api/save_export_profile',
      body: {
        request: {
          name: 'Client Web',
          format: 'jpeg',
          quality: 85,
          maxSide: 2048,
          colorSpace: 'srgb',
          keepExif: false,
          outputSharpen: 25,
        },
      },
    });

    await api.deleteExportProfile('client-web');
    expect(calls[15]).toEqual({ url: 'api/delete_export_profile', body: { slug: 'client-web' } });

    await api.listProofingPicks();
    expect(calls[16]).toEqual({ url: 'api/list_proofing_picks', body: {} });

    expect(api.exportDownloadUrl('abc123')).toBe('export/abc123');
  });
});

describe('FakeSidecarApi', () => {
  it('computes deterministic 12-hex editHash over active ops in order', () => {
    expect(fakeEditHash([])).toBeNull();
    expect(fakeEditHash([exposureOp(1, { enabled: false })])).toBeNull();

    const a = fakeEditHash([exposureOp(0.5, { id: 'one' }), contrastOp(15, { id: 'two' })]);
    const b = fakeEditHash([
      exposureOp(0.5, { id: 'other-id', label: 'Bright' }),
      contrastOp(15, { id: 'another' }),
      { id: 'disabled', op: 'saturation', enabled: false, params: { value: 40 } },
    ]);
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(b).toBe(a);

    // Order matters (A52) and param values matter
    const reordered = fakeEditHash([contrastOp(15), exposureOp(0.5)]);
    const differentParam = fakeEditHash([exposureOp(0.75), contrastOp(15)]);
    expect(reordered).not.toBe(a);
    expect(differentParam).not.toBe(a);

    // Object key order inside params is canonicalized
    const wb1 = fakeEditHash([
      { id: 'w1', op: 'whiteBalance', enabled: true, params: { temperature: 10, tint: -5 } },
    ]);
    const wb2 = fakeEditHash([
      { id: 'w2', op: 'whiteBalance', enabled: true, params: { tint: -5, temperature: 10 } },
    ]);
    expect(wb1).toBe(wb2);
  });

  it('stores, loads, clones and cleans up sidecars in memory and updates item states', async () => {
    const api = new FakeSidecarApi();
    const base = photo('DSC01.ARW');
    const v01 = variantPhoto(base, '01', { variantLabel: 'B&W' });
    api.seed([base, v01]);

    // Default empty sidecar before any save
    const initial = await api.getSidecar('scan-1', base.id);
    expect(initial).toEqual({
      source: 'DSC01.ARW',
      variant: null,
      label: null,
      tags: EMPTY_TAGS,
      ops: [],
      editHash: null,
      updatedAt: null,
    });

    // Save ops and verify state + isolation from caller mutations
    const ops: EditOp[] = [exposureOp(1.2), contrastOp(20, { enabled: false })];
    const saved = await api.saveSidecar('scan-1', base.id, ops);
    expect(saved.editHash).toMatch(/^[0-9a-f]{12}$/);
    expect(saved.updatedAt).not.toBeNull();
    expect(api.states.get(base.id)).toMatchObject({
      id: base.id,
      editHash: saved.editHash,
      opCount: 1,
    });

    // Mutating caller input does not alter stored sidecar
    ops[0].params['ev'] = -5;
    const loaded = await api.getSidecar('scan-1', base.id);
    expect(loaded.ops[0].params['ev']).toBe(1.2);
    expect(loaded.editHash).toBe(saved.editHash);

    // Clearing ops on a base photo removes the sidecar (A61)
    const cleared = await api.saveSidecar('scan-1', base.id, []);
    expect(cleared.editHash).toBeNull();
    expect(cleared.updatedAt).toBeNull();
    expect(api.sidecars.has(base.id)).toBe(false);
    expect(api.states.get(base.id)?.editHash).toBeUndefined();
    expect(api.states.get(base.id)?.opCount).toBe(0);

    // Variants preserve their sidecar and optional label even with empty ops
    const vSaved = await api.saveSidecar('scan-1', v01.id, [], 'Crisp B&W');
    expect(vSaved.variant).toBe('01');
    expect(vSaved.label).toBe('Crisp B&W');
    expect(vSaved.updatedAt).not.toBeNull();
    expect(api.sidecars.has(v01.id)).toBe(true);
    expect(api.states.get(v01.id)?.variantLabel).toBe('Crisp B&W');
  });

  it('rejects saveSidecar when readOnly is enabled while still allowing getSidecar', async () => {
    const api = new FakeSidecarApi();
    const base = photo('a.jpg');
    api.seed([base]);
    const saved = await api.saveSidecar('scan-1', base.id, [exposureOp(0.5)]);

    api.readOnly = true;
    await expect(api.saveSidecar('scan-1', base.id, [exposureOp(1.0)])).rejects.toMatchObject({
      code: 'read_only',
    });

    // getSidecar remains allowed in read-only mode and still sees prior ops
    const loaded = await api.getSidecar('scan-1', base.id);
    expect(loaded.editHash).toBe(saved.editHash);
    expect(loaded.ops).toEqual([exposureOp(0.5)]);
  });
});
