// Unified 3-LOD instanced loader for An Giang river tourist places:
//   1. Làng bè Châu Đốc (floating fish-raft village, catwalks, sampans, Phà Châu Giang ferries)
//   2. Chợ nổi Long Xuyên (floating market trading boats with cây bẹo poles & sampans)
//   3. Khu lưu niệm Chủ tịch Tôn Đức Thắng (Cù Lao Ông Hổ memorial hall, stilt house, yard & river landing)
// Places floating assets at exact runtime terrain.waterHeightAt(x, north) and bank assets at terrain.heightAt(x, north).
import * as THREE from 'three';

export class RiverPlace {
  constructor(parent, library, Instanced, terrain, meta, data, lodScale = null) {
    Object.assign(this, { lib: library, Instanced, terrain, meta, data, lodScale });
    this.group = new THREE.Group();
    this.group.name = data.groupName || ('river-' + data.id);
    parent.add(this.group);
    this.instances = new Map();
    this.active = new Map();
    this.capacity = new Map();
    this.groundCache = new Map();
    this.retry = true;
    this.frame = 0;
    this.last = new THREE.Vector3(Infinity, Infinity, Infinity);
    this.stats = { triangles: 0, calls: 0, near: 0, mid: 0, far: 0, total: 0 };
    if (typeof window !== 'undefined') (window.__riverPlaces ||= {})[data.id] = this;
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
      if (r.ground === 'water') {
        // Exact runtime river surface height (already includes vert_exag inside terrain.waterHeightAt)
        const wh = this.terrain ? this.terrain.waterHeightAt(r.x, r.north) : (r.level_m || 0) * this.meta.vert_exag;
        h = wh + (r.y_offset || 0);
      } else if (r.ground === 'fixed') {
        h = (r.level_m || 0) * this.meta.vert_exag + (r.y_offset || 0);
      } else {
        // Land / riverbank structure with optional corner-aware grounding
        const hc = this.terrain ? this.terrain.heightAt(r.x, r.north) : (r.level_m || 0);
        h = hc * this.meta.vert_exag + (r.y_offset || 0);
      }
      this.groundCache.set(r.id, h);
    }
    return h;
  }

  matrix(r) {
    const yaw = Math.atan2(Math.cos(r.front), -Math.sin(r.front));
    const y = this.groundY(r);
    return new THREE.Matrix4().compose(
      new THREE.Vector3(r.x, y, -r.north),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0, yaw, 0)),
      new THREE.Vector3(r.scale_x || 1, r.ground === 'water' ? 1 : this.meta.vert_exag, r.scale_z || 1),
    );
  }

  update(camera) {
    if (!this.group.visible || !this.group.parent.visible) return;
    if (++this.frame % 12 && !this.retry && this.last.distanceToSquared(camera.position) < 9) return;
    this.last.copy(camera.position);
    this.retry = false;
    const s = this.lodScale, ns = s?.near ?? 1, ms = s?.mid ?? 1, xs = s?.max ?? 1, ls = s?.limit ?? 1;
    const out = new Map(), p = camera.position, candidates = [];
    for (const r of this.data.instances) {
      const y = this.groundY(r);
      const d = Math.hypot(r.x - p.x, r.north + p.z, y - p.y);
      if (d > r.max_m * xs) { this.active.delete(r.id); continue; }
      const previous = this.active.get(r.id);
      const margin = (r.kind === 'ferry' || r.kind === 'main' ? 25 : 15) * ns;
      candidates.push({ r, d, previous, near: r.near_m * ns + (previous === r.model ? margin : -margin) });
    }
    const detailed = new Set();
    for (const [group, limit] of Object.entries(this.data.nearLimits || {})) {
      const cap = ls < 1 ? Math.max(1, Math.round(limit * ls)) : limit;
      const eligible = candidates.filter(c => c.r.detail_group === group && c.d < c.near);
      eligible.sort((a, b) => (a.d - (a.previous === a.r.model ? 10 : 0)) - (b.d - (b.previous === b.r.model ? 10 : 0)) || a.r.id.localeCompare(b.r.id));
      for (const c of eligible.slice(0, cap)) detailed.add(c.r.id);
    }
    let cNear = 0, cMid = 0, cFar = 0;
    for (const { r, d, previous, near } of candidates) {
      const mid = r.mid_model || (r.model + '-mid');
      const margin = 25 * ms;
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
      if (id === r.model) cNear++;
      else if (id === mid) cMid++;
      else cFar++;
      if (!out.has(id)) out.set(id, []);
      out.get(id).push(this.matrix(r));
    }
    const prefix = this.data.meshPrefix || this.group.name;
    for (const [id] of out) {
      if (this.instances.has(id)) continue;
      const model = this.lib.get(id);
      if (!model) { this.retry = true; continue; }
      const it = new this.Instanced(model, this.capacity.get(id), this.group);
      for (const m of it.meshes) {
        m.name = id.includes('ferry') ? `${prefix}-ferries`
          : (id.includes('sampan') || id.includes('boat') || id.includes('market-')) ? `${prefix}-boats`
          : id.includes('raft') ? `${prefix}-rafts`
          : `${prefix}-structures`;
        m.userData.riverPlace = this.data.id;
        m.userData.noShadow = id.endsWith('-lod');
      }
      this.instances.set(id, it);
    }
    this.stats = { triangles: 0, calls: 0, near: cNear, mid: cMid, far: cFar, total: cNear + cMid + cFar };
    for (const [id, it] of this.instances) {
      const matrices = out.get(id) || [];
      it.set(matrices);
      if (!matrices.length) continue;
      for (const m of it.meshes) {
        this.stats.calls++;
        this.stats.triangles += (m.geometry.index?.count || m.geometry.attributes.position.count) / 3 * m.count;
      }
    }
  }
}
