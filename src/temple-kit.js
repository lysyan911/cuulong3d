// Original An Giang Vietnamese & Hoa temples, đình, tịnh xá, churches, Cham mosques & Cao Đài kit (158 compounds, 230 instances).
// Instanced 3-LOD loader (near / -mid / -lod) with strict nearLimits, hillside-safe runtime terrain grounding & live stats.
import * as THREE from 'three';

export class TempleKit {
  constructor(parent, library, Instanced, terrain, meta, data, lodScale = null) {
    Object.assign(this, { lib: library, Instanced, terrain, meta, data, lodScale });
    this.group = new THREE.Group();
    this.group.name = 'temples-kit';
    parent.add(this.group);
    this.instances = new Map();
    this.active = new Map();
    this.capacity = new Map();
    this.groundCache = new Map();
    this.retry = true;
    this.frame = 0;
    this.last = new THREE.Vector3(Infinity, Infinity, Infinity);
    this.stats = { triangles: 0, calls: 0, mains: 0, gates: 0, ancillaries: 0 };
    for (const r of data.instances) {
      for (const id of new Set([r.model, r.mid_model, r.far].filter(Boolean))) {
        this.capacity.set(id, (this.capacity.get(id) || 0) + 1);
      }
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
        if (r.kind === 'main') {
          // Sample 4 corners around footprint so uphill side never buries steps while clamping to -3.0 m plinth skirt (0 floaters!).
          const rad = 8.5;
          const hs = [
            hc,
            this.terrain.heightAt(r.x + rad, r.north),
            this.terrain.heightAt(r.x - rad, r.north),
            this.terrain.heightAt(r.x, r.north + rad),
            this.terrain.heightAt(r.x, r.north - rad),
          ];
          const hmax = Math.max(...hs), hmin = Math.min(...hs);
          h = Math.min(hc + Math.min(0.9, (hmax - hc) * 0.35), hmin + 2.85);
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
      const margin = (r.kind === 'main' ? 25 : 15) * ns;
      candidates.push({ r, d, previous, near: r.near_m * ns + (previous === r.model ? margin : -margin) });
    }
    // Cap nearest detailed sites so dense towns (Châu Đốc, Long Xuyên) stay strictly inside GPU draw/triangle budgets.
    const detailed = new Set();
    for (const [group, limit] of Object.entries(this.data.nearLimits || {})) {
      const cap = ls < 1 ? Math.max(1, Math.round(limit * ls)) : limit;
      const eligible = candidates.filter(c => c.r.detail_group === group && c.d < c.near);
      eligible.sort((a, b) => (a.d - (a.previous === a.r.model ? 12 : 0)) - (b.d - (b.previous === b.r.model ? 12 : 0)) || a.r.id.localeCompare(b.r.id));
      for (const c of eligible.slice(0, cap)) detailed.add(c.r.id);
    }
    for (const { r, d, previous, near } of candidates) {
      const mid = r.mid_model || (r.model + '-mid');
      const margin = (r.kind === 'main' ? 40 : 25) * ms;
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
        m.name = id.startsWith('church-') ? 'temples-kit-churches'
          : id.startsWith('mosque-') ? 'temples-kit-mosques'
          : id.startsWith('caodai-') ? 'temples-kit-caodai'
          : (id.includes('-gate-') || id === 'mosque-gate') ? 'temples-kit-gates'
          : 'temples-kit-temples';
        m.userData.templeKit = true;
        m.userData.noShadow = id.endsWith('-lod');
      }
      this.instances.set(id, it);
    }
    this.stats = { triangles: 0, calls: 0, mains: 0, gates: 0, ancillaries: 0 };
    for (const [id, it] of this.instances) {
      const matrices = out.get(id) || [];
      it.set(matrices);
      if (!matrices.length) continue;
      const kind = (id.includes('-gate-') || id === 'mosque-gate') ? 'gates'
        : (id.includes('bell-tower') || id.includes('quan-am')) ? 'ancillaries'
        : 'mains';
      this.stats[kind] += matrices.length;
      for (const m of it.meshes) {
        this.stats.calls++;
        this.stats.triangles += (m.geometry.index?.count || m.geometry.attributes.position.count) / 3 * m.count;
      }
    }
  }
}
