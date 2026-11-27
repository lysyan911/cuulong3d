// Original Búng Bình Thiên round-3 Cham bank village kit (stilt houses, timber landings, moored sampans).
// Representative kit placement on real detached Overture footprints inside evidenced Cham segments.
import * as THREE from 'three';

export class BungVillage {
  constructor(parent, library, Instanced, terrain, meta, data, lodScale = null) {
    Object.assign(this, { lib: library, Instanced, terrain, meta, data, lodScale });
    this.group = new THREE.Group();
    this.group.name = 'bung-cham-village';
    parent.add(this.group);
    this.instances = new Map();
    this.active = new Map();
    this.capacity = new Map();
    this.groundCache = new Map();
    this.retry = true;
    this.frame = 0;
    this.last = new THREE.Vector3(Infinity, Infinity, Infinity);
    this.stats = { triangles: 0, calls: 0, houses: 0, landings: 0, boats: 0 };
    for (const r of data.instances) {
      for (const id of new Set([r.model, r.mid_model || (r.kind !== 'boat' ? r.model + '-mid' : null), r.far].filter(Boolean))) {
        this.capacity.set(id, (this.capacity.get(id) || 0) + 1);
      }
      // Warm far/mid fallback LODs at low priority so banks never look empty while approaching.
      if (r.far) this.lib.prepare(r.far, 0);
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
      const mid = r.mid_model || (r.kind !== 'boat' ? r.model + '-mid' : r.model);
      const want = (r.near_only || d < r.near_m * ns) ? r.model : d < r.mid_m * ms ? mid : r.far;
      if (want && !seen.has(want)) { seen.add(want); this.lib.prepare(want, priority); }
    }
  }

  groundY(r) {
    if (r.kind !== 'house') return (r.level_m || 0) * this.meta.vert_exag;
    let h = this.groundCache.get(r.id);
    if (h === undefined) {
      const sampled = this.terrain ? this.terrain.heightAt(r.x, r.north) : r.level_m;
      // Lakeside stilt houses right on the coarse OSM shore edge keep bank deck elevation while deep -1.8m posts anchor into the slope.
      h = sampled > 0.75 ? sampled : r.level_m;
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
    if (++this.frame % 12 && !this.retry && this.last.distanceToSquared(camera.position) < 9) return;
    this.last.copy(camera.position);
    this.retry = false;
    const s = this.lodScale, ns = s?.near ?? 1, ms = s?.mid ?? 1, xs = s?.max ?? 1, ls = s?.limit ?? 1;
    const out = new Map(), p = camera.position, candidates = [];
    for (const r of this.data.instances) {
      const y = this.groundY(r);
      const d = Math.hypot(r.x - p.x, r.north + p.z, y - p.y);
      const previous = this.active.get(r.id);
      const margin = (r.kind === 'house' ? 15 : 10) * ns;
      candidates.push({ r, d, previous, near: r.near_m * ns + (previous === r.model ? margin : -margin) });
    }
    // Cap nearest detailed houses so triangle/draw budgets stay tight on integrated GPUs.
    const detailed = new Set();
    for (const [group, limit] of Object.entries(this.data.nearLimits || {})) {
      const cap = ls < 1 ? Math.max(1, Math.round(limit * ls)) : limit;
      const eligible = candidates.filter(c => c.r.detail_group === group && c.d <= c.r.max_m * xs && c.d < c.near);
      eligible.sort((a, b) => (a.d - (a.previous === a.r.model ? 6 : 0)) - (b.d - (b.previous === b.r.model ? 6 : 0)) || a.r.id.localeCompare(b.r.id));
      for (const c of eligible.slice(0, cap)) detailed.add(c.r.id);
    }
    for (const { r, d, previous, near } of candidates) {
      if (d > r.max_m * xs) { this.active.delete(r.id); continue; }
      const mid = r.mid_model || (r.kind !== 'boat' ? r.model + '-mid' : r.model);
      const margin = (r.kind === 'house' ? 20 : 12) * ms;
      const middle = r.mid_m * ms + (previous === mid ? margin : -margin);
      const allowNear = !r.detail_group || detailed.has(r.id);
      const want = r.near_only || (d < near && allowNear) ? r.model : d < middle ? mid : r.far;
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
        m.name = id.startsWith('bung-house-') ? 'bung-cham-houses'
          : id.startsWith('bung-landing-') ? 'bung-cham-landings'
          : 'bung-cham-boats';
        m.userData.bungVillage = true;
        m.userData.noShadow = id.endsWith('-lod');
      }
      this.instances.set(id, it);
    }
    this.stats = { triangles: 0, calls: 0, houses: 0, landings: 0, boats: 0 };
    for (const [id, it] of this.instances) {
      const matrices = out.get(id) || [];
      it.set(matrices);
      if (!matrices.length) continue;
      const kind = id.startsWith('bung-house-') ? 'houses' : id.startsWith('bung-landing-') ? 'landings' : 'boats';
      this.stats[kind] += matrices.length;
      for (const m of it.meshes) {
        this.stats.calls++;
        this.stats.triangles += (m.geometry.index?.count || m.geometry.attributes.position.count) / 3 * m.count;
      }
    }
  }
}
