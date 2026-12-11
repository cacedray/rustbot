// Terrain in three rings of falling detail around the view, from the map file (read in worldWorker.js), painted with
// the map's own splat weights: the game's ground textures where available, flat colours otherwise.
import * as THREE from "three";

const PALETTE = [0x6b5137, 0xe9eef2, 0xc7b182, 0x6f6a63, 0x56703a, 0x3c5228, 0x77736b, 0x86796a]; // dirt snow sand rock grass forest stones gravel
const inset = (b, m) => [b[0] + m, b[1] - m, b[2] + m, b[3] - m];

export function createTerrain(ctx) {
	const { scene } = ctx, stats = ctx.stats, Q = ctx.Q;
	const terrainUniforms = { uLayers: { value: new Array(8).fill(null) }, uPal: { value: PALETTE.map((h) => new THREE.Color(h)) }, uUseTex: { value: 0 } };
	const terrainMat = new THREE.MeshStandardMaterial({ roughness: 0.95, metalness: 0, envMapIntensity: 0.35 });
	terrainMat.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, terrainUniforms);
		sh.vertexShader = sh.vertexShader
			.replace("#include <common>", "#include <common>\nattribute vec4 splatA;\nattribute vec4 splatB;\nvarying vec4 vSA;\nvarying vec4 vSB;\nvarying vec3 vWp;")
			.replace("#include <begin_vertex>", "#include <begin_vertex>\nvSA = splatA; vSB = splatB; vWp = (modelMatrix * vec4(position, 1.0)).xyz;");
		const layer = (i, w) => `{ vec3 c = mix(uPal[${i}], mix(texture2D(uLayers[${i}], uvF).rgb, texture2D(uLayers[${i}], uvN).rgb, nearK), uUseTex); acc += c * ${w}; tot += ${w}; }`;
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", "#include <common>\nuniform sampler2D uLayers[8];\nuniform vec3 uPal[8];\nuniform float uUseTex;\nvarying vec4 vSA;\nvarying vec4 vSB;\nvarying vec3 vWp;")
			.replace("#include <map_fragment>", `{
				vec2 uvN = vWp.xz * 0.11; vec2 uvF = vWp.xz * 0.013;
				float nearK = clamp(1.0 - distance(vWp, cameraPosition) / 70.0, 0.0, 1.0);
				vec3 acc = vec3(0.0); float tot = 0.0;
				${layer(0, "vSA.x")} ${layer(1, "vSA.y")} ${layer(2, "vSA.z")} ${layer(3, "vSA.w")}
				${layer(4, "vSB.x")} ${layer(5, "vSB.y")} ${layer(6, "vSB.z")} ${layer(7, "vSB.w")}
				diffuseColor.rgb = acc / max(tot, 0.001);
			}`);
	};
	async function loadTerrainTextures() {
		if (!Q.terrainTex) return;
		try {
			const m = await ctx.assets.loadManifest();
			const env = await ctx.assets.fetchJson(m.environment);
			const layers = env.terrain[0].layers;
			const tex = await Promise.all(layers.slice(0, 8).map((l) => ctx.assets.loadTexture(l.albedoHeight).then((t) => { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; t.needsUpdate = true; return t; })));
			if (ctx.disposed) { for (const t of tex) t.dispose(); return; }
			terrainUniforms.uLayers.value = tex; terrainUniforms.uUseTex.value = 1; ctx.invalidate();
		} catch (e) { stats.err = "terrain textures: " + String(e.message || e).slice(0, 100); }
	}
	// hole = [x0, x1, z0, z1] in world metres: quads fully inside are left out (a finer ring covers them).
	// The triangles are built in the map worker (terrainMesh.js); here they only become a mesh.
	async function fetchPatch(x, z, half, stride, cutHoles, hole) {
		const r = await ctx.worldClient.ring(x, z, half, stride, cutHoles, hole);
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(r.pos, 3));
		g.setAttribute("normal", new THREE.BufferAttribute(r.normal, 3));
		g.setAttribute("splatA", new THREE.BufferAttribute(r.sa, 4, true));
		g.setAttribute("splatB", new THREE.BufferAttribute(r.sb, 4, true));
		g.setIndex(new THREE.BufferAttribute(r.index, 1));
		g.computeBoundingSphere();
		const mesh = new THREE.Mesh(g, terrainMat); mesh.receiveShadow = true;
		// Rivers and lakes of this ring ride along as a child of its ground, so they are added, lowered and removed with it.
		if (r.water) mesh.add(ctx.water.inland(r.water.pos, r.water.index));
		return { mesh, bounds: r.bounds, tris: r.tris, heights: r.heights, at: r.at };
	}
	const freeRing = (r) => { r.mesh.geometry.dispose(); for (const c of r.mesh.children) c.geometry.dispose(); };
	let rings = [], terrainAt = null, terrainBusy = false, texturesAsked = false, wanted = null;
	// x, z in Rust coordinates. Rebuilt only once the view has left the middle of the detailed ring. A request that
	// comes in while a build runs (the first one waits for the whole map file) is kept, and built right after.
	async function ensureTerrain(x, z) {
		const size = ctx.world && ctx.world.size;
		if (terrainBusy) { wanted = { x, z }; return; }
		if (!size || ctx.disposed || (terrainAt && Math.hypot(terrainAt.x - x, terrainAt.z - z) < Q.nearHalf * 0.45)) return;
		terrainBusy = true; wanted = null;
		const url = ctx.worldClient.url;
		try {
			terrainAt = { x, z };
			const b = await ctx.worldClient.biomeAt(x, z); ctx.biome = b.biome;
			const near = await fetchPatch(x, z, Q.nearHalf, 1, true, null);
			const mid = Q.midHalf ? await fetchPatch(x, z, Q.midHalf, 5, false, inset(near.bounds, 6)) : null;
			const far = await fetchPatch(0, 0, size / 2, Q.farStride, false, inset((mid || near).bounds, 25));
			if (mid) mid.mesh.position.y = -0.35; far.mesh.position.y = -1.2; // tucks the coarser ring under the finer one at the seam
			const fresh = [near, mid, far].filter(Boolean);
			if (ctx.disposed || url !== ctx.worldClient.url) { for (const r of fresh) freeRing(r); throw new Error("superseded"); }
			for (const r of rings) { scene.remove(r.mesh); freeRing(r); }
			rings = fresh; for (const r of rings) scene.add(r.mesh);
			stats.counts.terrain++;
			ctx.water.setGround(near.heights, ...near.at); // the sea fades out over the shallows of the detailed ground
			stats.terrain = `${Math.round(rings.reduce((a, r) => a + r.tris, 0) / 1000)}k triangles in ${rings.length} rings, biome ${ctx.biome}`;
			if (!texturesAsked) { texturesAsked = true; loadTerrainTextures(); ctx.water.loadTextures(); }
			ctx.invalidate();
			ctx.entities.loadMapPrefabs(x, z).catch((e) => { if (!ctx.disposed) stats.err = "map prefabs: " + String(e.message); });
		} catch (e) { if (!ctx.disposed && e.message !== "superseded") stats.err = "terrain: " + String(e.message || e); terrainAt = null; }
		terrainBusy = false;
		if (wanted && terrainAt) { const w = wanted; wanted = null; ensureTerrain(w.x, w.z); }
	}
	function reset() { terrainAt = null; } // a different map: the next view builds the ground afresh
	function dispose() {
		for (const r of rings) freeRing(r);
		for (const t of terrainUniforms.uLayers.value) if (t) t.dispose();
		terrainMat.dispose();
	}
	return { ensureTerrain, reset, hasGround: () => rings.length > 0, dispose };
}
