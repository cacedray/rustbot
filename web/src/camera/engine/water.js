// The sea, and the rivers and lakes: the game's own colour and its two ripple textures drifting over each other, reflecting the sky. Over the
// detailed ground it clears up towards the shore (setGround), so the waterline is a soft fade like in the game instead
// of the hard, stepped edge where a flat plane cuts through a beach whose heights come in 3 cm steps.
import * as THREE from "three";

export function createWater(ctx) {
	const stats = ctx.stats;
	const waterUniforms = { uTime: { value: 0 }, uN1: { value: null }, uN2: { value: null }, uOn: { value: 0 },
		uGround: { value: null }, uGroundOn: { value: 0 }, uGroundAt: { value: new THREE.Vector4() }, uFade: { value: new THREE.Vector2(80, 115) } }; // uGroundAt: x0, z0 (Rust), step, size in samples
	const waterMat = new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(0.042, 0.076, 0.135), roughness: 0.07, metalness: 0, transparent: true, opacity: 0.95, depthWrite: false });
	waterMat.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, waterUniforms);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vWaterPos;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvWaterPos = (modelMatrix * vec4(position, 1.0)).xyz;");
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", `#include <common>
uniform float uTime; uniform float uOn; uniform sampler2D uN1; uniform sampler2D uN2; varying vec3 vWaterPos;
uniform sampler2D uGround; uniform float uGroundOn; uniform vec4 uGroundAt; uniform vec2 uFade;
float groundAt(vec2 p) { // the detailed ground's height at Rust (x, z), blended between its samples by hand (a float texture is not filtered everywhere)
	vec2 f = (p - uGroundAt.xy) / uGroundAt.z; ivec2 i = ivec2(floor(f)); vec2 t = fract(f); int n = int(uGroundAt.w) - 1;
	ivec2 a = clamp(i, ivec2(0), ivec2(n)), b = clamp(i + 1, ivec2(0), ivec2(n));
	return mix(mix(texelFetch(uGround, a, 0).r, texelFetch(uGround, ivec2(b.x, a.y), 0).r, t.x), mix(texelFetch(uGround, ivec2(a.x, b.y), 0).r, texelFetch(uGround, b, 0).r, t.x), t.y);
}
vec3 waterDetail(sampler2D map, vec2 uv, float strength) { vec3 n = texture2D(map, uv).xyz * 2.0 - 1.0; return vec3(n.xy * strength, n.z); }`)
			.replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
if (uOn > 0.5) {
	vec2 uv = vec2(vWaterPos.x, -vWaterPos.z) * 0.1;
	float calm = 1.0 / (1.0 + distance(vWaterPos, cameraPosition) * 0.0035); // ripples fade with distance, so the far sea does not sparkle
	vec3 d1 = waterDetail(uN1, uv + vec2(0.437, 0.437) * 0.1 * uTime, 0.2 * calm);
	vec3 d2 = waterDetail(uN2, uv * 1.37 + vec2(0.5, -0.5) * 0.1 * uTime, 0.2 * calm);
	vec3 big = waterDetail(uN2, uv * 0.10 - vec2(0.5, -0.5) * 0.05 * uTime, 0.15 * calm);
	vec3 detail = normalize(vec3(d1.xy + d2.xy + big.xy, d1.z * d2.z * big.z));
	normal = normalize((viewMatrix * vec4(detail.x, detail.z, -detail.y, 0.0)).xyz);
}
// Clear over the last 15 cm of depth towards the shore (40 cm made whole shallow lagoons read as dry sand), near the view, fading back to the plain sea further out (uFade,
// 80 to 115 m on a graphics card). The detailed ground re-centres before the view gets nearer than 55 % of its half
// width to its edge (126 m; terrain.js; a little less while the new one is being built), so the fade stays off the
// edge and does not jump when the ground moves.
if (uGroundOn > 0.5) {
	vec2 g = vec2(vWaterPos.x, -vWaterPos.z), e = (g - uGroundAt.xy) / uGroundAt.z;
	float near = 1.0 - smoothstep(uFade.x, uFade.y, distance(vWaterPos.xz, cameraPosition.xz));
	if (near > 0.0 && e.x >= 0.0 && e.y >= 0.0 && e.x <= uGroundAt.w - 1.0 && e.y <= uGroundAt.w - 1.0) diffuseColor.a *= mix(1.0, smoothstep(0.0, 0.15, vWaterPos.y - groundAt(g)), near);
}`);
	};
	const water = new THREE.Mesh(new THREE.PlaneGeometry(14000, 14000).rotateX(-Math.PI / 2), waterMat);
	// The sea sits 2.24 cm below zero. Flat shores in the map file are stored at exactly sea level, so a sea at 0 was
	// level with the ground there and the two took turns being in front from one frame to the next: whole beaches
	// flickered between sand and water as the camera moved. The ground's heights come in steps of 3.05 cm (1000 m over
	// 32766), and the coarser rings sit 0.35 m and 1.2 m lower (terrain.js); -2.24 cm keeps at least 8 mm from every
	// one of those, so it is always clear which is in front. (Over the detailed ground the shallows fade out anyway;
	// beyond it, this is what keeps the waterline still.)
	water.position.y = -0.0224; water.renderOrder = 2; ctx.scene.add(water);
	async function loadTextures() {
		try {
			const m = await ctx.assets.loadManifest(), env = await ctx.assets.fetchJson(m.environment), props = (env.water && env.water.oceanMaterial && env.water.oceanMaterial.properties) || {};
			const [n1, n2] = await Promise.all([props._FallbackNormals1, props._FallbackNormals2].map((u) => ctx.assets.loadTexture(u).then((t) => { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.NoColorSpace; t.anisotropy = 4; t.needsUpdate = true; return t; })));
			if (ctx.disposed) { n1.dispose(); n2.dispose(); return; }
			waterUniforms.uN1.value = n1; waterUniforms.uN2.value = n2; waterUniforms.uOn.value = 1; ctx.invalidate();
		} catch (e) { stats.err = "water textures: " + String(e.message || e).slice(0, 90); }
	}
	// A river or lake surface (waterMesh.js): the sea's own look on triangles at the water's level. The fade towards the
	// shore above works from the surface's height over the ground, so the banks get the same soft waterline.
	function inland(pos, index) {
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
		const up = new Float32Array(pos.length); for (let i = 1; i < up.length; i += 3) up[i] = 1;
		g.setAttribute("normal", new THREE.BufferAttribute(up, 3));
		g.setIndex(new THREE.BufferAttribute(index, 1));
		g.computeBoundingSphere();
		const m = new THREE.Mesh(g, waterMat); m.renderOrder = 2;
		return m;
	}
	const setTime = (seconds) => { waterUniforms.uTime.value = seconds; };
	// The detailed ground's heights (Float32Array n*n, row by row from Rust (x0, z0), step metres apart), each time it
	// re-centres.
	function setGround(heights, x0, z0, step, n) {
		let t = waterUniforms.uGround.value;
		if (!t || t.image.width !== n) {
			if (t) t.dispose();
			t = new THREE.DataTexture(heights, n, n, THREE.RedFormat, THREE.FloatType);
			t.minFilter = t.magFilter = THREE.NearestFilter; t.generateMipmaps = false;
			waterUniforms.uGround.value = t;
		} else t.image.data = heights;
		t.needsUpdate = true;
		waterUniforms.uGroundAt.value.set(x0, z0, step, n); waterUniforms.uGroundOn.value = 1;
		const keep = 0.55 * (n - 1) * step / 2; waterUniforms.uFade.value.set(Math.max(0, keep - 45), Math.max(1, keep - 10));
		ctx.invalidate();
	}
	function dispose() {
		water.geometry.dispose(); waterMat.dispose();
		for (const t of [waterUniforms.uN1.value, waterUniforms.uN2.value, waterUniforms.uGround.value]) if (t) t.dispose();
	}
	return { loadTextures, setTime, setGround, inland, dispose };
}
