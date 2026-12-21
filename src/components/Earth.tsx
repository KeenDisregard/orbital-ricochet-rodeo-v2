import { useMemo, useRef, type ReactNode } from 'react';
import { useFrame, useLoader } from '@react-three/fiber';
import {
    AdditiveBlending,
    BackSide,
    ClampToEdgeWrapping,
    RepeatWrapping,
    ShaderMaterial,
    TextureLoader,
    Vector3,
    type Mesh
} from 'three';
import { useStore } from '../store/useStore';
import { calculateGMST } from '../math/coordinate-transforms';
import { timeService } from '../services/TimeService';
import { resolveBasePrefix } from '../utils/tleCatalog';

interface EarthProps {
    children?: ReactNode;
}

const CLOUD_VERT = /* glsl */ `
varying vec3 vWorldNormal;
varying vec3 vLocalPos;
void main() {
    vLocalPos = normalize(position);
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const ATMOSPHERE_VERT = /* glsl */ `
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
}
`;

const ATMOSPHERE_FRAG = /* glsl */ `
precision highp float;
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
    float rim = clamp(0.62 - dot(normalize(vNormal), normalize(vViewDir)), 0.0, 1.0);
    float intensity = pow(rim, 3.2) * 0.85;
    gl_FragColor = vec4(0.32, 0.62, 1.0, intensity);
}
`;

/**
 * Soft, feathered procedural cloud shader with smooth solar terminator falloff
 * (no hard discard seam) and gentle translucent opacity over oceans and continents.
 */
const CLOUD_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uSunDir;
varying vec3 vWorldNormal;
varying vec3 vLocalPos;

float hash31(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.yzx + 33.33);
    return fract((p.x + p.y) * p.z);
}

float noise3(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = hash31(i + vec3(0.0, 0.0, 0.0));
    float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash31(i + vec3(1.0, 1.0, 1.0));
    float nx00 = mix(n000, n100, f.x);
    float nx10 = mix(n010, n110, f.x);
    float nx01 = mix(n001, n101, f.x);
    float nx11 = mix(n011, n111, f.x);
    float nxy0 = mix(nx00, nx10, f.y);
    float nxy1 = mix(nx01, nx11, f.y);
    return mix(nxy0, nxy1, f.z);
}

float fbm(vec3 p) {
    float val = 0.0;
    float amp = 0.5;
    for (int i = 0; i < 4; i++) {
        val += amp * noise3(p);
        p *= 2.02;
        amp *= 0.5;
    }
    return val;
}

void main() {
    float ndotl = dot(normalize(vWorldNormal), normalize(uSunDir));
    float sunFade = smoothstep(-0.15, 0.55, ndotl);
    float ridge = fbm(vLocalPos * 5.2 + vec3(1.2, 0.4, 2.7));
    float cloudMask = smoothstep(0.49, 0.74, ridge);
    float alpha = cloudMask * (0.10 + 0.34 * sunFade);
    if (alpha <= 0.005) {
        discard;
    }
    vec3 color = mix(vec3(0.32, 0.42, 0.58), vec3(220.0 / 255.0, 228.0 / 255.0, 236.0 / 255.0), sunFade);
    gl_FragColor = vec4(color, alpha);
}
`;

export function Earth({ children }: EarthProps) {
    const meshRef = useRef<Mesh>(null);
    const basePrefix = resolveBasePrefix();

    const [colorMap, bumpMap, specularMap] = useLoader(TextureLoader, [
        `${basePrefix}assets/textures/earth-blue-marble.jpg`,
        `${basePrefix}assets/textures/earth-topology.png`,
        `${basePrefix}assets/textures/earth-water.png`,
    ]);

    useMemo(() => {
        for (const tex of [colorMap, bumpMap, specularMap]) {
            tex.wrapS = RepeatWrapping;
            tex.wrapT = ClampToEdgeWrapping;
            tex.needsUpdate = true;
        }
    }, [colorMap, bumpMap, specularMap]);

    const cloudMaterial = useMemo(() => {
        return new ShaderMaterial({
            vertexShader: CLOUD_VERT,
            fragmentShader: CLOUD_FRAG,
            uniforms: {
                uSunDir: { value: new Vector3(10, 0, 5).normalize() }
            },
            transparent: true,
            depthWrite: false,
            toneMapped: false
        });
    }, []);

    const atmosphereMaterial = useMemo(() => {
        return new ShaderMaterial({
            vertexShader: ATMOSPHERE_VERT,
            fragmentShader: ATMOSPHERE_FRAG,
            blending: AdditiveBlending,
            side: BackSide,
            transparent: true,
            depthWrite: false
        });
    }, []);

    useFrame(() => {
        if (meshRef.current) {
            const ctx = timeService.getContext(useStore.getState().simulationTime);
            const gmst = calculateGMST(new Date(ctx.ut1));
            meshRef.current.rotation.y = gmst;
        }
    });

    return (
        <mesh ref={meshRef} scale={[1, 1, 1]} raycast={() => null}>
            <sphereGeometry args={[6371, 72, 72]} />
            <meshPhongMaterial
                map={colorMap}
                bumpMap={bumpMap}
                bumpScale={18}
                specularMap={specularMap}
                specular={0x3a6ca8}
                shininess={18}
                emissive={0x071933}
                emissiveIntensity={0.65}
            />
            <mesh name="earth-sunlit-clouds" material={cloudMaterial} raycast={() => null}>
                <sphereGeometry args={[6392, 64, 64]} />
            </mesh>
            <mesh name="earth-atmosphere-halo" material={atmosphereMaterial} raycast={() => null}>
                <sphereGeometry args={[6560, 64, 64]} />
            </mesh>
            {children}
        </mesh>
    );
}
