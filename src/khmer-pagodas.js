// Original Bảy Núi Khmer Theravāda pagoda kit (26 verified compounds across Tri Tôn & Tịnh Biên).
// Instanced 3-LOD loader (near / -mid / -lod) with strict nearLimits, runtime terrain grounding & stats.
import * as THREE from 'three';

export class KhmerPagodas {
  constructor(parent, library, Instanced, terrain, meta, data, lodScale = null) {
    Object.assign(this, { lib: library, Instanced, terrain, meta, data, lodScale });
    this.group = new THREE.Group();
    this.group.name = 'khmer-pagodas';
    parent.add(this.group);
    this.instances = new Map();
    this.active = new Map();
    this.capacity = new Map();
    this.groundCache = new Map();
    this.retry = true;
    this.frame = 0;
    this.last = new THREE.Vector3(Infinity, Infinity, Infinity);
    this.stats = { triangles: 0, calls: 0, viharas: 0, buildings: 0, gates: 0, stupas: 0, walls: 0 };
    for (const r of data.instances) {
      for (const id of new Set([r.model, r.mid_model, r.far].filter(Boolean))) {
        this.capacity.set(id, (this.capacity.get(id) || 0) + 1);
      }
      // Warm far silhouettes of viharas quietly so distant Bảy Núi skylines populate smoothly.
      if (r.kind === 'vihara' && r.far) this.lib.prepare(r.far, 0);
    }
  }

  prefetch(pos, priority = 3) {
    if (!this.group.visible || !this.group.parent.visible) return;
    const s = this.lodScale, ns = s?.near ?? 1, ms = s?.mid ?? 1, xs = s?.max ?? 1;
    const seen = new Set();
    for (const r of this.data.instances) {
      const y = this.groundY(r);
      const d = Math.hypot(r.x - pos.x, r.north + pos.z, y - pos.y);
      if (d > r.max_m * xs) continue;
      const mid = r.mid_model || (r.model + '-mid');
      const want = d < r.near_m * ns ? r.model : d < r.mid_m * ms ? mid : r.far;
      if (want && !seen.has(want)) { seen.add(want); this.lib.prepare(want, priority); }
    }
  }

  groundY(r) {
    let h = this.groundCache.get(r.id);
    if (h === undefined) {
      if (this.terrain) {
        const hc = this.terrain.heightAt(r.x, r.north);
        if (r.kind === 'vihara' || r.kind === 'sala' || r.kind === 'monks') {
          // Sample 4 corners around footprint so uphill side never buries steps while clamping to downhill skirt depth (0 floaters).
          const rad = r.kind === 'vihara' ? 11 : r.kind === 'sala' ? 9 : 7;
          const hs = [
            hc,
            this.terrain.heightAt(r.x + rad, r.north),
            this.terrain.heightAt(r.x - rad, r.north),
            this.terrain.heightAt(r.x, r.north + rad),
            this.terrain.heightAt(r.x, r.north - rad),
          ];
          const hmax = Math.max(...hs), hmin = Math.min(...hs);
          const skirt = r.kind === 'monks' ? 1.85 : 2.45;
          h = Math.min(hc + Math.min(0.8, (hmax - hc) * 0.35), hmin + skirt);
        } else {
          h = hc;
        }
      } else {
        h = r.level_m || 0;
      }
      this.groundCache.set(r.id, h);
    }
    return h * this.meta.vert_exag;
  }

  matrix(r) {
    const yaw = Math.atan2(Math.cos(r.front), -Math.sin(r.front));
    const y = this.groundY(r);
    return new THREE.Matrix4().compose(
      new THREE.Vector3(r.x, y, -r.north),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0, yaw, 0)),
      new THREE.Vector3(r.scale_x || 1, this.meta.vert_exag, r.scale_z || 1),
    );
  }

  update(camera) {
    if (!this.group.visible || !this.group.parent.visible) return;
    if (++this.frame % 12 && !this.retry && this.last.distanceToSquared(camera.position) < 16) return;
    this.last.copy(camera.position);
    this.retry = false;
    const s = this.lodScale, ns = s?.near ?? 1, ms = s?.mid ?? 1, xs = s?.max ?? 1, ls = s?.limit ?? 1;
    const out = new Map(), p = camera.position, candidates = [];
    for (const r of this.data.instances) {
      const y = this.groundY(r);
      const d = Math.hypot(r.x - p.x, r.north + p.z, y - p.y);
      if (d > r.max_m * xs) { this.active.delete(r.id); continue; }
      const previous = this.active.get(r.id);
      const margin = (r.kind === 'vihara' ? 25 : 15) * ns;
      candidates.push({ r, d, previous, near: r.near_m * ns + (previous === r.model ? margin : -margin) });
    }
    // Cap nearest detailed viharas & ancillary halls so multi-pagoda panoramas stay inside GPU budgets.
    const detailed = new Set();
    for (const [group, limit] of Object.entries(this.data.nearLimits || {})) {
      const cap = ls < 1 ? Math.max(1, Math.round(limit * ls)) : limit;
      const eligible = candidates.filter(c => c.r.detail_group === group && c.d < c.near);
      eligible.sort((a, b) => (a.d - (a.previous === a.r.model ? 12 : 0)) - (b.d - (b.previous === b.r.model ? 12 : 0)) || a.r.id.localeCompare(b.r.id));
      for (const c of eligible.slice(0, cap)) detailed.add(c.r.id);
    }
    for (const { r, d, previous, near } of candidates) {
      const mid = r.mid_model || (r.model + '-mid');
      const margin = (r.kind === 'vihara' ? 40 : 25) * ms;
      const middle = r.mid_m * ms + (previous === mid ? margin : -margin);
      const allowNear = !r.detail_group || detailed.has(r.id);
      const want = (d < near && allowNear) ? r.model : d < middle ? mid : r.far;
      if (!want) { this.active.delete(r.id); continue; }
      const ready = this.lib.get(want);
      if (!ready) this.retry = true;
      const safePrev = previous === r.model && !allowNear ? null : previous;
      const fallback = safePrev || (mid && this.lib.get(mid) ? mid : r.far && this.lib.get(r.far) ? r.far : null);
      const id = ready ? want : fallback;
      if (!id) { this.active.delete(r.id); continue; }
      this.active.set(r.id, id);
      if (!out.has(id)) out.set(id, []);
      out.get(id).push(this.matrix(r));
    }
    for (const [id] of out) {
      if (this.instances.has(id)) continue;
      const model = this.lib.get(id);
      if (!model) { this.retry = true; continue; }
      const it = new this.Instanced(model, this.capacity.get(id), this.group);
      for (const m of it.meshes) {
        m.name = id.startsWith('khmer-vihara-') ? 'khmer-pagoda-viharas'
          : id.startsWith('khmer-gate-') ? 'khmer-pagoda-gates'
          : id.startsWith('khmer-stupa-') ? 'khmer-pagoda-stupas'
          : id.startsWith('khmer-wall-') ? 'khmer-pagoda-walls'
          : 'khmer-pagoda-buildings';
        m.userData.khmerPagodas = true;
        m.userData.noShadow = id.endsWith('-lod');
      }
      this.instances.set(id, it);
    }
    this.stats = { triangles: 0, calls: 0, viharas: 0, buildings: 0, gates: 0, stupas: 0, walls: 0 };
    for (const [id, it] of this.instances) {
      const matrices = out.get(id) || [];
      it.set(matrices);
      if (!matrices.length) continue;
      const kind = id.startsWith('khmer-vihara-') ? 'viharas'
        : id.startsWith('khmer-gate-') ? 'gates'
        : id.startsWith('khmer-stupa-') ? 'stupas'
        : id.startsWith('khmer-wall-') ? 'walls'
        : 'buildings';
      this.stats[kind] += matrices.length;
      for (const m of it.meshes) {
        this.stats.calls++;
        this.stats.triangles += (m.geometry.index?.count || m.geometry.attributes.position.count) / 3 * m.count;
      }
    }
  }
}
