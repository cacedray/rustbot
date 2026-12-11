// Static models drawn in batches. A base is thousands of copies of a few dozen models, and drawing each copy on its
// own cost a draw call per mesh, twice (the sun's shadow pass draws them again): over 5000 calls a frame in a busy
// area, which is what made it lag. Here every mesh is put into one BatchedMesh per look (material + vertex layout),
// which draws all its visible copies in one call and culls each copy against the view (and the shadow box) itself.
//  - the asset store gives every model file its own copy of the same material, so looks are matched by what they
//    are (textures, colours, flags), not by object: one batch serves every model that looks the same
//  - things that move between the game's updates (players, animals, held items) are never batched; a batched copy
//    is only moved when the game moves or turns it (move)
import * as THREE from "three";

const FLIP = new THREE.Matrix4().makeScale(-1, 1, 1); // a mirrored copy goes into a batch that is itself mirrored, so its faces still point out
const _m = new THREE.Matrix4(), _s = new THREE.Sphere();

export function createBatches(ctx) {
	const batches = new Map(); // look key -> batch
	const plans = new WeakMap(); // model scene -> [{ geometry, material, local, key }] or null: it cannot be batched
	const ids = new WeakMap(); let nextId = 1;
	const idOf = (x) => { if (!x) return 0; let i = ids.get(x); if (!i) { i = nextId++; ids.set(x, i); } return i; };
	const counts = { batches: 0, copies: 0 };

	function lookKey(m, g, o) {
		const tex = Object.keys(m).filter((k) => m[k] && m[k].isTexture).map((k) => `${k}=${idOf(m[k])}`).join(",");
		const lay = Object.keys(g.attributes).sort().map((k) => { const a = g.attributes[k]; return `${k}:${a.itemSize}${a.normalized ? "n" : ""}${(a.isInterleavedBufferAttribute ? a.data.array : a.array).constructor.name}`; }).join(",");
		return [m.type, tex, m.color ? m.color.getHex() : "", m.emissive ? m.emissive.getHex() : "", m.emissiveIntensity, m.roughness, m.metalness, m.opacity, m.transparent, m.alphaTest, m.alphaToCoverage,
			m.side, m.colorWrite, m.depthWrite, m.depthTest, m.blending, m.vertexColors, m.polygonOffset, m.polygonOffsetFactor, m.polygonOffsetUnits, m.flatShading, m.envMapIntensity,
			m.normalScale ? m.normalScale.x + "/" + m.normalScale.y : "", m.aoMapIntensity, m.fog, m.toneMapped, lay, g.index ? "i" : "", o.castShadow, o.receiveShadow, ctx.layers.keyOf(m)].join("|");
	}
	// What a model is made of, worked out once per model. Anything with a skeleton, morphs or several materials on
	// one mesh is left to the old way (a clone).
	function plan(src) {
		if (plans.has(src)) return plans.get(src);
		let out = [];
		src.traverse((o) => {
			if (!out) return;
			if (o.isSkinnedMesh || o.isInstancedMesh || o.isBatchedMesh || o.isPoints || o.isLine || o.isSprite) { out = null; return; }
			if (!o.isMesh || !o.visible) return;
			const g = o.geometry, m = o.material;
			if (Array.isArray(m) || Object.keys(g.morphAttributes).length || !g.attributes.position) { out = null; return; }
			if (!g.boundingSphere) g.computeBoundingSphere();
			out.push({ geometry: g, material: m, local: o.matrixWorld.clone(), key: lookKey(m, g, o), castShadow: o.castShadow, receiveShadow: o.receiveShadow });
		});
		plans.set(src, out);
		return out;
	}

	function makeBatch(key, part, flip) {
		const v = Math.max(4096, part.geometry.attributes.position.count * 2), n = Math.max(2048, (part.geometry.index ? part.geometry.index.count : 0) * 2);
		// A material of its own (sharing the textures): three keeps one compiled program per material and object kind,
		// so a material shared with a clone, a tree or another batch would be switched back and forth every frame.
		// (layers.clone: a plain clone() would drop a layered material's shader and uniforms)
		const bm = new THREE.BatchedMesh(64, v, n, ctx.layers.clone(part.material));
		bm.castShadow = part.castShadow; bm.receiveShadow = part.receiveShadow; ctx.gfx.ownDepth(bm); // its own shadow-pass material (see scene.js)
		// three 0.170 asks for bm.colorTexture where BatchedMesh keeps _colorsTexture; while it is undefined, every draw
		// of every batch looks like a program change and costs a full program lookup (getParameters), main and shadow
		bm.colorTexture = null;
		bm.sortObjects = !!part.material.transparent; // opaque copies need no order; sorting them every frame is wasted time
		bm.matrixAutoUpdate = false; if (flip) { bm.matrix.copy(FLIP); bm.matrixWorldNeedsUpdate = true; }
		bm.boundingSphere = new THREE.Sphere(new THREE.Vector3(), -1); // grows with every copy, so a batch far outside the view is skipped whole
		const b = { key, bm, geoIds: new Map(), live: 0, maxV: v, maxI: n, flip };
		ctx.scene.add(bm); counts.batches++;
		// A new look needs its shader program built, which took up to a quarter of a second on the main thread, mid
		// flight. It is built in the background where the browser can, and the batch shows once it is ready. (After
		// this call returns, so the first model is in: the program depends on the vertex layout.)
		bm.visible = false;
		Promise.resolve().then(() => ctx.renderer.compileAsync(bm, ctx.camera, ctx.scene)).catch(() => {}).then(() => { if (!ctx.disposed) { bm.visible = true; ctx.invalidate(); } });
		return b;
	}
	function geometryId(b, g) {
		let id = b.geoIds.get(g);
		if (id !== undefined) return id;
		const bm = b.bm, nv = g.attributes.position.count, ni = g.index ? g.index.count : 0;
		if (nv > bm.unusedVertexCount || ni > bm.unusedIndexCount) { // room for it: double, or more if one model needs it
			b.maxV = Math.max(b.maxV * 2, b.maxV - bm.unusedVertexCount + nv); b.maxI = Math.max(b.maxI * 2, b.maxI - bm.unusedIndexCount + ni);
			bm.setGeometrySize(b.maxV, b.maxI);
		}
		id = bm.addGeometry(g);
		b.geoIds.set(g, id);
		return id;
	}

	// world: where the model's root is. Returns a handle for move / remove, or null when the model cannot be batched.
	function add(src, world) {
		const parts = plan(src);
		if (!parts || !parts.length) return parts ? [] : null;
		const handle = [];
		for (const part of parts) {
			_m.multiplyMatrices(world, part.local);
			const flip = _m.determinant() < 0, key = part.key + (flip ? "|flip" : "");
			let b = batches.get(key); if (!b) { b = makeBatch(key, part, flip); batches.set(key, b); }
			const gid = geometryId(b, part.geometry);
			if (b.live >= b.bm.maxInstanceCount) b.bm.setInstanceCount(b.bm.maxInstanceCount * 2);
			const id = b.bm.addInstance(gid); b.live++; counts.copies++;
			const h = { b, id, part };
			place(h, world); handle.push(h);
		}
		ctx.invalidate();
		return handle;
	}
	function place(h, world) {
		const b = h.b;
		_m.multiplyMatrices(world, h.part.local); if (b.flip) _m.premultiply(FLIP);
		b.bm.setMatrixAt(h.id, _m);
		b.bm.getBoundingSphereAt(b.bm.getGeometryIdAt(h.id), _s).applyMatrix4(_m);
		const bs = b.bm.boundingSphere; if (bs.radius < 0) bs.copy(_s); else bs.union(_s);
	}
	function move(handle, world) { if (handle) { for (const h of handle) place(h, world); ctx.invalidate(); } }
	function remove(handle) {
		if (!handle) return;
		for (const h of handle) { h.b.bm.deleteInstance(h.id); h.b.live--; counts.copies--; }
		handle.length = 0;
		ctx.invalidate();
	}
	function dispose() { for (const b of batches.values()) { ctx.scene.remove(b.bm); b.bm.dispose(); b.bm.material.dispose(); b.bm.customDepthMaterial.dispose(); } batches.clear(); }
	return { add, move, remove, counts, dispose };
}
