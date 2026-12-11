// Materials the game mixes from several textures, the way Facepunch's own viewer draws them. The asset store marks
// them with extensions of its own on the glTF material:
//  - RUST_blend_layers: up to four more surfaces (asphalt, concrete, dirt, snow on ice) laid over the base one. How
//    much of each shows at a point is a WEIGHT, kept in a channel of the mesh's vertex colour (or of a weight texture)
//    and broken up by a mask texture. The stock loader takes any vertex colour for a tint, so a runway showed its
//    weights as red, green and black blotches. Here the colour is read as weights and the layers are mixed.
//  - RUST_terrain_layer: the surface fades into the ground under it (the rim of a frozen lake, the edge of a runway,
//    snow on a rock), by vertex colour or by a mask texture. The ground's colour comes from ground.js. The game's
//    third way (by height above the ground) is not done: such a material keeps its own surface.
//  - RUST_particle_layer: a coat of snow or dust on the faces that look up. No textures, just a colour.
// A material with none of these is left exactly as the loader made it. Everything is added to the stock material's
// shader (onBeforeCompile), so lights, shadows, fog and the batches (batches.js) work as before; materials that mix
// the same way share one compiled program and differ only in their uniforms.
import * as THREE from "three";
import { GROUND_CHUNK } from "./ground.js";

const MAX_UNITS = 16; // textures one fragment shader may read: what WebGL2 guarantees, and what most GPUs stop at
const FIXED_UNITS = 5; // sky reflections, the sun's shadow, a batch's two lookup textures, and one to spare
const GROUND_UNITS = 3; // ground.js: two weight textures and the ground's layers

const uvOf = (set) => (set === 1 ? "vRustUv1" : "vRustUv");
const vec4 = (a, b, c, d) => new THREE.Vector4(a, b, c, d);
// Unity's direction in the models' axes, as the reference turns it.
const dirOf = (d) => vec4(-(d ? d[0] : 0), d ? d[1] : 1, -(d ? d[2] : 0), 0);
// Two texture slots of one material that would read the same texels: one sampler can serve both.
const sameSampler = (a, b) => !!a && !!b && (a === b || (a.source === b.source && a.offset.equals(b.offset) && a.repeat.equals(b.repeat) && a.center.equals(b.center) && a.rotation === b.rotation && a.channel === b.channel));

const VERTEX_PARS = `
#ifdef RUST_VERTEX_COLOR
attribute vec4 color;
#endif
#if defined(RUST_UV1) && !defined(USE_UV1)
attribute vec2 uv1;
#endif
varying vec4 vRustColor;
varying vec2 vRustUv;
varying vec2 vRustUv1;
varying vec3 vRustWorld;`;
const VERTEX_UV = `
#ifdef RUST_VERTEX_COLOR
vRustColor = color;
#else
vRustColor = vec4(1.0);
#endif
vRustUv = uv;
#ifdef RUST_UV1
vRustUv1 = uv1;
#else
vRustUv1 = vec2(0.0);
#endif`;
const VERTEX_WORLD = `
{
	vec4 rustAt = vec4(transformed, 1.0);
	#ifdef USE_BATCHING
	rustAt = batchingMatrix * rustAt;
	#endif
	#ifdef USE_INSTANCING
	rustAt = instanceMatrix * rustAt;
	#endif
	vRustWorld = (modelMatrix * rustAt).xyz;
}`;
const FRAGMENT_PARS = `
varying vec4 vRustColor;
varying vec2 vRustUv;
varying vec2 vRustUv1;
varying vec3 vRustWorld;
uniform sampler2D rustBlendWeight;
#ifdef RUST_PARTICLE_LAYER
uniform vec4 rustParticleColor;
uniform vec4 rustParticleParams;
uniform vec4 rustParticleDirection;
#endif
#ifdef RUST_TERRAIN_LAYER
uniform vec4 rustTerrainParams;
uniform vec4 rustTerrainDirection;
uniform sampler2D rustTerrainMask;
uniform vec4 rustTerrainMaskTransform;
${GROUND_CHUNK}
#endif`;
// RUST_TERRAIN_LAYER says where the weight comes from: 1 a mask texture, 2 the vertex colour's alpha, 3 its red.
// The ground takes over where the weight (times the ground's own height, or how far the face looks up) is high.
const TERRAIN = `
#ifdef RUST_TERRAIN_LAYER
if (uGroundOn > 0.5) {
#if RUST_TERRAIN_LAYER == 1
#ifdef RUST_TERRAIN_MASK_UV1
	float alpha = texture2D(rustTerrainMask, vRustUv1 * rustTerrainMaskTransform.xy + rustTerrainMaskTransform.zw).r;
#else
	float alpha = texture2D(rustTerrainMask, vRustUv * rustTerrainMaskTransform.xy + rustTerrainMaskTransform.zw).r;
#endif
#ifdef RUST_TERRAIN_MASK_INVERT
	alpha = 1.0 - alpha;
#endif
#elif RUST_TERRAIN_LAYER == 2
	float alpha = vRustColor.a;
#else
	float alpha = vRustColor.r;
#endif
	vec3 rustUp = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
	float facing = clamp(dot(rustUp, rustTerrainDirection.xyz), 0.0, 1.0);
	vec2 groundDx = dFdx(vRustWorld.xz); vec2 groundDy = dFdy(vRustWorld.xz);
	// most of a rock has no ground on it: the ground is only read where some will show
	if (alpha * (rustTerrainParams.x < 0.5 ? 1.0 : facing) > 0.002) {
		vec4 ground = rustGround(vRustWorld, groundDx, groundDy);
		float detail = rustTerrainParams.x < 0.5 ? ground.a : facing;
		float t = clamp(pow(abs(alpha * detail * (1.0 + rustTerrainParams.y)), rustTerrainParams.z), 0.0, 1.0);
		diffuseColor.rgb = mix(diffuseColor.rgb, ground.rgb, t);
		roughnessFactor = mix(roughnessFactor, 0.95, t);
		metalnessFactor = mix(metalnessFactor, 0.0, t);
	}
}
#endif`;
const PARTICLE = `
#ifdef RUST_PARTICLE_LAYER
{
	vec3 rustUp = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
	float facing = clamp(dot(rustUp, rustParticleDirection.xyz), 0.0, 1.0);
	float t = clamp(pow(facing * (1.0 + rustParticleParams.x) + 0.000001, rustParticleParams.y), 0.0, 1.0) * rustParticleColor.a;
	diffuseColor.rgb = mix(diffuseColor.rgb, rustParticleColor.rgb, t);
	roughnessFactor = mix(roughnessFactor, rustParticleParams.w, t);
	metalnessFactor = mix(metalnessFactor, rustParticleParams.z, t);
}
#endif`;

// Which of the layers' textures get a texture unit. When they do not all fit, textures are given up one by one,
// the last layer's first, colour textures before masks: a layer then shows the average colour (or average mask) the
// asset store wrote down for exactly this, and a layer without one is left out. A texture the base surface already
// uses ("map") costs nothing. fits(n): can n more textures be bound; it books them when they can.
function choose(layers, baseIndex, fits) {
	const flatAlbedo = new Set(), flatMask = new Set(), gone = new Set();
	const count = () => {
		const n = new Set();
		layers.forEach((l, i) => { if (gone.has(i)) return; if (!flatAlbedo.has(i)) n.add(l.albedoTexture.index); if (l.maskTexture && !flatMask.has(i)) n.add(l.maskTexture.index); });
		n.delete(baseIndex);
		return n.size;
	};
	const back = [...layers.keys()].reverse();
	const steps = [
		...[...new Set(back.map((i) => layers[i].albedoTexture.index))].filter((t) => t !== baseIndex).map((t) => () => layers.forEach((l, i) => { if (l.albedoTexture.index === t) (l.albedoAverage ? flatAlbedo : gone).add(i); })),
		...[...new Set(back.flatMap((i) => (layers[i].maskTexture ? [layers[i].maskTexture.index] : [])))].map((t) => () => layers.forEach((l, i) => { if (l.maskTexture && l.maskTexture.index === t) (l.maskAverage ? flatMask : gone).add(i); })),
	];
	while (!fits(count())) { const s = steps.shift(); if (!s) break; s(); }
	const names = new Map(); if (baseIndex !== undefined) names.set(baseIndex, "map");
	const nameOf = (index, name) => { if (!names.has(index)) names.set(index, name); return names.get(index); };
	return layers.map((l, i) => ({ l, i })).filter(({ i }) => !gone.has(i)).map(({ l, i }, n) => ({
		l, albedo: flatAlbedo.has(i) ? null : nameOf(l.albedoTexture.index, `rustBlendAlbedo${n}`), mask: l.maskTexture && !flatMask.has(i) ? nameOf(l.maskTexture.index, `rustBlendMask${n}`) : null,
	}));
}
// One layer's share of the fragment shader. Its weight is the vertex colour's channel times the mask, sharpened
// (factor, falloff); the surface's colour, roughness and metalness move towards the layer's by that much.
// Which channel it is (and the layer's own strength, where the game multiplies that in) is a uniform, not shader
// text: rustBlendPick is 0 everywhere but in that channel. Fewer different shaders to build that way.
function layerCode(p, n, fromTexture) {
	const l = p.l, mUv = uvOf(l.maskUvSet), flat = !p.mask && !!l.maskTexture;
	const fine = p.mask ? `texture2D(${p.mask}, ${mUv} * rustBlendMaskTransform${n}.xy + rustBlendMaskTransform${n}.zw).g` : flat ? `rustBlendMaskAverage${n}.x` : "0.0";
	const coarse = p.mask ? `texture2D(${p.mask}, ${mUv}).a` : flat ? `rustBlendMaskAverage${n}.y` : "0.0";
	const inv = (x) => (l.maskInvert ? `(1.0 - ${x})` : x);
	const mask = l.maskLowFrequency ? `saturate(${inv(fine)} * ${inv(coarse)} + ${inv(coarse)})` : inv(fine);
	const weight = `dot(${fromTexture ? "rustBlendWeights" : "vRustColor"}, rustBlendPick${n})`;
	const albedo = p.albedo ? `texture2D(${p.albedo}, ${uvOf(l.albedoUvSet)} * rustBlendAlbedoTransform${n}.xy + rustBlendAlbedoTransform${n}.zw)` : `rustBlendAverage${n}`;
	const colour = l.albedoTintByAlpha ? `mix(a.rgb, a.rgb * rustBlendColor${n}.rgb, a.a)` : `a.rgb * rustBlendColor${n}.rgb`;
	return `{
	float t = saturate(pow(abs(${weight} * ${mask} * (1.0 + rustBlendParams${n}.x)), rustBlendParams${n}.y));
	vec4 a = ${albedo};
	diffuseColor.rgb = mix(diffuseColor.rgb, ${colour}, t);
	float cover = rustCoverage + t - rustCoverage * t;
	rustRoughness = mix(rustRoughness, rustBlendParams${n}.w, t / max(cover, 1e-4));
	rustMetalness = mix(rustMetalness, rustBlendParams${n}.z, t / max(cover, 1e-4));
	rustCoverage = cover;
}`;
}

export function createLayers(ctx) {
	// A CPU renderer pays for every texture read: there the layers show their average colours and nothing reads the ground.
	const cap = ctx.SOFTWARE ? 0 : Math.min(MAX_UNITS, ctx.renderer.capabilities.maxTextures);
	const counts = { materials: 0, flat: 0, failed: 0 }; // layered materials made, layers shown as a flat colour for want of a texture unit, materials left plain after an error

	async function setup(m, o, parser) {
		const ext = (m.userData && m.userData.gltfExtensions) || {};
		const blend = ext.RUST_blend_layers || null, particle = ext.RUST_particle_layer || null;
		let terrain = ext.RUST_terrain_layer || null;
		if (!blend && !terrain && !particle) return;
		const g = o.geometry, hasColor = !!g.attributes.color, hasUv1 = !!g.attributes.uv1;
		const mode = terrain ? String(terrain.mode || "") : "", byVertex = /^vertex/.test(mode);
		// Is the vertex colour a tint after all? A blend material says so itself; otherwise it is one unless it is the
		// ground's weight.
		const tint = hasColor && (blend ? !!blend.vertexTint : m.vertexColors && !byVertex);
		if (terrain && (ctx.SOFTWARE || !(byVertex || (mode === "mask" && terrain.maskTexture)))) terrain = null;
		const layers = ((blend && blend.layers) || []).filter((l) => l && l.albedoTexture && typeof l.weight === "string" && l.weight.length === 1 && "rgba".includes(l.weight));
		if (!m.isMeshStandardMaterial || (!layers.length && !terrain && !particle)) { m.vertexColors = tint; return; } // nothing to mix: the plain surface, tinted only by a real tint
		m.vertexColors = false;

		const def = parser.json.materials[(parser.associations.get(m) || {}).materials] || {};
		const baseRef = m.map && def.pbrMetallicRoughness ? def.pbrMetallicRoughness.baseColorTexture : null;
		// the metal and shadowing slots usually hold the roughness texture again: read through its sampler, they cost no unit
		const mergeMetal = sameSampler(m.metalnessMap, m.roughnessMap), mergeAo = sameSampler(m.aoMap, m.roughnessMap);
		const weightRef = (blend && blend.weightTexture) || null;
		let units = FIXED_UNITS + Object.keys(m).filter((k) => m[k] && m[k].isTexture).length - (mergeMetal ? 1 : 0) - (mergeAo ? 1 : 0)
			+ (weightRef ? 1 : 0) + (terrain ? GROUND_UNITS + (mode === "mask" ? 1 : 0) : 0);
		const fits = (n) => { if (n > 0 && units + n > cap) return false; units += n; return true; };
		const picked = choose(layers, baseRef ? baseRef.index : undefined, fits);
		counts.flat += picked.filter((p) => !p.albedo).length + (layers.length - picked.length);

		const texture = async (ref, colorSpace) => {
			const t = await parser.getDependency("texture", ref.index);
			if (t.colorSpace !== colorSpace) { t.colorSpace = colorSpace; t.needsUpdate = true; }
			return t;
		};
		const U = {}, shape = []; // the uniforms, and everything that decides the shader's text
		const key = []; // what tells this material's look from another's with the same shader
		const put = (name, value) => { U[name] = { value }; key.push(name, value && value.isTexture ? value.uuid : value && value.toArray ? value.toArray().join(",") : String(value)); };
		if (weightRef) put("rustBlendWeight", await texture(weightRef, THREE.NoColorSpace));
		const own = await Promise.all(picked.map((p, n) => Promise.all([
			p.albedo === `rustBlendAlbedo${n}` ? texture(p.l.albedoTexture, THREE.SRGBColorSpace) : null,
			p.mask === `rustBlendMask${n}` ? texture(p.l.maskTexture, THREE.NoColorSpace) : null,
		])));
		let pars = "", body = weightRef ? `vec4 rustBlendWeights = texture2D(rustBlendWeight, ${uvOf(blend.weightUvSet)});\n` : "";
		picked.forEach((p, n) => {
			const l = p.l, [albedo, mask] = own[n], two = (v, d) => (Array.isArray(v) && v.length >= 2 ? v : d);
			if (albedo) { put(`rustBlendAlbedo${n}`, albedo); pars += `uniform sampler2D rustBlendAlbedo${n};\n`; }
			if (mask) { put(`rustBlendMask${n}`, mask); pars += `uniform sampler2D rustBlendMask${n};\n`; }
			put(`rustBlendAlbedoTransform${n}`, vec4(...two(l.albedoScale, [1, 1]), ...two(l.albedoOffset, [0, 0])));
			put(`rustBlendMaskTransform${n}`, vec4(...two(l.maskScale, [1, 1]), ...two(l.maskOffset, [0, 0])));
			const color = Array.isArray(l.color) && l.color.length === 4 ? l.color : [1, 1, 1, 1], pick = [0, 0, 0, 0];
			pick["rgba".indexOf(l.weight)] = l.weightByColorAlpha ? color[3] : 1;
			put(`rustBlendColor${n}`, vec4(...color));
			put(`rustBlendPick${n}`, vec4(...pick));
			put(`rustBlendParams${n}`, vec4(+l.factor || 0, l.falloff === undefined ? 1 : +l.falloff, +l.metallicFactor || 0, l.roughnessFactor === undefined ? 1 : +l.roughnessFactor));
			put(`rustBlendAverage${n}`, vec4(...(l.albedoAverage || [1, 1, 1, 1])));
			put(`rustBlendMaskAverage${n}`, vec4(...(l.maskAverage || [0, 0]), 0, 0));
			pars += `uniform vec4 rustBlendAlbedoTransform${n};\nuniform vec4 rustBlendMaskTransform${n};\nuniform vec4 rustBlendColor${n};\nuniform vec4 rustBlendPick${n};\nuniform vec4 rustBlendParams${n};\nuniform vec4 rustBlendAverage${n};\nuniform vec4 rustBlendMaskAverage${n};\n`;
			body += layerCode(p, n, !!weightRef) + "\n";
		});
		const defines = {};
		if (hasColor) defines.RUST_VERTEX_COLOR = "";
		if (tint) defines.RUST_VERTEX_TINT = "";
		if (hasUv1) defines.RUST_UV1 = "";
		if (particle) {
			defines.RUST_PARTICLE_LAYER = "";
			put("rustParticleColor", vec4(...(particle.color || [1, 1, 1]).slice(0, 3), particle.amount === undefined ? 1 : +particle.amount));
			put("rustParticleParams", vec4(+particle.factor || 0, particle.falloff === undefined ? 1 : +particle.falloff, +particle.metallicFactor || 0, particle.roughnessFactor === undefined ? 1 : +particle.roughnessFactor));
			put("rustParticleDirection", dirOf(particle.direction));
		}
		if (terrain) {
			defines.RUST_TERRAIN_LAYER = mode === "mask" ? "1" : mode === "vertexAlpha" ? "2" : "3";
			put("rustTerrainParams", vec4(+terrain.blendDetail || 0, +terrain.factor || 0, terrain.falloff === undefined ? 1 : +terrain.falloff, 0));
			put("rustTerrainDirection", dirOf(terrain.direction));
			if (mode === "mask") {
				put("rustTerrainMask", await texture(terrain.maskTexture, THREE.NoColorSpace));
				put("rustTerrainMaskTransform", vec4(...(terrain.maskScale || [1, 1]), ...(terrain.maskOffset || [0, 0])));
				if (terrain.maskUvSet === 1 && hasUv1) defines.RUST_TERRAIN_MASK_UV1 = "";
				if (terrain.maskInvert) defines.RUST_TERRAIN_MASK_INVERT = "";
			}
			ctx.ground.need();
		}
		shape.push(pars, body, mergeMetal, mergeAo, Object.entries(defines).join(";"));
		const ground = terrain ? ctx.ground.uniforms : null;
		const compile = (sh) => {
			Object.assign(sh.uniforms, U, ground);
			sh.vertexShader = sh.vertexShader
				.replace("#include <common>", "#include <common>" + VERTEX_PARS)
				.replace("#include <uv_vertex>", "#include <uv_vertex>" + VERTEX_UV)
				.replace("#include <project_vertex>", "#include <project_vertex>" + VERTEX_WORLD);
			sh.fragmentShader = sh.fragmentShader
				.replace("#include <common>", "#include <common>" + FRAGMENT_PARS + "\n" + pars)
				.replace("#include <map_fragment>", `#include <map_fragment>
#ifdef RUST_VERTEX_TINT
diffuseColor.rgb *= vRustColor.rgb;
#endif
float rustRoughness = 0.0;
float rustMetalness = 0.0;
float rustCoverage = 0.0;
${body}`)
				.replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, rustRoughness, rustCoverage);")
				.replace("#include <metalnessmap_fragment>", "#include <metalnessmap_fragment>\nmetalnessFactor = mix(metalnessFactor, rustMetalness, rustCoverage);")
				.replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>" + TERRAIN + PARTICLE);
			if (mergeMetal) sh.fragmentShader = sh.fragmentShader.replace("#include <metalnessmap_pars_fragment>", "")
				.replace("#include <metalnessmap_fragment>", THREE.ShaderChunk.metalnessmap_fragment.replace("texture2D( metalnessMap, vMetalnessMapUv )", "texture2D( roughnessMap, vRoughnessMapUv )"));
			if (mergeAo) sh.fragmentShader = sh.fragmentShader.replace("#include <aomap_pars_fragment>", THREE.ShaderChunk.aomap_pars_fragment.replace("uniform sampler2D aoMap;", ""))
				.replace("#include <aomap_fragment>", THREE.ShaderChunk.aomap_fragment.replace("texture2D( aoMap, vAoMapUv )", "texture2D( roughnessMap, vRoughnessMapUv )"));
		};
		const programKey = "rust-layers:" + shape.join("|");
		m.rustLayers = { key: programKey + "#" + key.join(","), defines, compile, programKey: () => programKey };
		m.defines = { ...m.defines, ...defines };
		m.onBeforeCompile = compile; m.customProgramCacheKey = m.rustLayers.programKey;
		m.needsUpdate = true; counts.materials++;
	}

	// Every layered material of a freshly loaded model, before anything draws it. Never fails the model: a material
	// whose textures do not arrive is left plain (and, having had weights for a colour, untinted).
	function apply(gltf) {
		const seen = new Set(), jobs = [];
		gltf.scene.traverse((o) => {
			if (!o.isMesh) return;
			for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
				if (!m || seen.has(m)) continue;
				seen.add(m);
				jobs.push(setup(m, o, gltf.parser).catch((e) => { counts.failed++; m.vertexColors = false; ctx.stats.err = "layers: " + String((e && e.message) || e).slice(0, 100); }));
			}
		});
		return Promise.all(jobs);
	}
	// A copy for a batch to own. Material.clone() carries neither the shader changes nor the uniforms.
	function clone(m) {
		const c = m.clone(), L = m.rustLayers;
		if (L) { c.rustLayers = L; Object.assign(c.defines, L.defines); c.onBeforeCompile = L.compile; c.customProgramCacheKey = L.programKey; }
		return c;
	}
	// Two materials with the same key look the same (batches.js sorts models into batches by look).
	const keyOf = (m) => (m.rustLayers ? m.rustLayers.key : "");
	return { apply, clone, keyOf, counts };
}
