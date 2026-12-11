// The sea: the game's own colour and its two ripple textures drifting over each other, reflecting the sky.
import * as THREE from "three";

export function createWater(ctx) {
	const stats = ctx.stats;
	const waterUniforms = { uTime: { value: 0 }, uN1: { value: null }, uN2: { value: null }, uOn: { value: 0 } };
	const waterMat = new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(0.042, 0.076, 0.135), roughness: 0.07, metalness: 0, transparent: true, opacity: 0.95, depthWrite: false });
	waterMat.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, waterUniforms);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vWaterPos;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvWaterPos = (modelMatrix * vec4(position, 1.0)).xyz;");
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", `#include <common>
uniform float uTime; uniform float uOn; uniform sampler2D uN1; uniform sampler2D uN2; varying vec3 vWaterPos;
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
}`);
	};
	const water = new THREE.Mesh(new THREE.PlaneGeometry(14000, 14000).rotateX(-Math.PI / 2), waterMat);
	water.renderOrder = 2; ctx.scene.add(water);
	async function loadTextures() {
		try {
			const m = await ctx.assets.loadManifest(), env = await ctx.assets.fetchJson(m.environment), props = (env.water && env.water.oceanMaterial && env.water.oceanMaterial.properties) || {};
			const [n1, n2] = await Promise.all([props._FallbackNormals1, props._FallbackNormals2].map((u) => ctx.assets.loadTexture(u).then((t) => { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.NoColorSpace; t.anisotropy = 4; t.needsUpdate = true; return t; })));
			if (ctx.disposed) { n1.dispose(); n2.dispose(); return; }
			waterUniforms.uN1.value = n1; waterUniforms.uN2.value = n2; waterUniforms.uOn.value = 1; ctx.invalidate();
		} catch (e) { stats.err = "water textures: " + String(e.message || e).slice(0, 90); }
	}
	const setTime = (seconds) => { waterUniforms.uTime.value = seconds; };
	function dispose() {
		water.geometry.dispose(); waterMat.dispose();
		for (const t of [waterUniforms.uN1.value, waterUniforms.uN2.value]) if (t) t.dispose();
	}
	return { loadTextures, setTime, dispose };
}
