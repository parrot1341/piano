/*
 * Freestanding WebAssembly SIMD128 kernel for JIT-MPE System S (MIT License).
 * Zero libc dependencies; compiles directly with:
 *   clang --target=wasm32 -O3 -msimd128 -fno-math-errno -nostdlib \
 *     -Wl,--no-entry -Wl,--export-dynamic -Wl,--initial-memory=2097152 -Wl,--max-memory=4194304 \
 *     -o frontend/public/models/jit-mpe-kernel.wasm frontend/scripts/jit_mpe_kernel.c
 */
#include <stdint.h>
#include <wasm_simd128.h>

#define BANDS 300
#define CH 24
#define NOTES 88
#define ND 64
#define RANK 16
#define NUM_SEP 7
#define NUM_HARMONICS 18
#define NUM_OFFSETS 15
#define NUM_DELAYS 5
#define NUM_ONSET_DELAYS 3

#define EXPORT __attribute__((visibility("default")))

/* Static weight arrays in linear WASM memory (4-byte aligned, SIMD-friendly layouts) */
static float g_features[2 * BANDS];

static float g_affine_mean[BANDS * 2];
static float g_affine_inv_std[BANDS * 2];

/* Layer 0 weight reordered [oc=24, dt=3, df=7, ic=2] */
static float g_l0_w[CH * 3 * 7 * 2];
static float g_l0_b[CH];

/* Layers 1..7 depthwise weights transposed [li=7, tap=21, ch=24] for f32x4 vectorization */
static float g_dw_w[NUM_SEP * 21 * CH];
static float g_dw_b[NUM_SEP * CH];
static float g_pw_w[NUM_SEP * CH * CH];
static float g_pw_b[NUM_SEP * CH];

static float g_gather_w[NUM_HARMONICS * CH * ND];
static float g_gather_b[ND];
static float g_note_b[NOTES * ND];

static float g_interval_w[NUM_OFFSETS * ND * RANK];
static float g_interval_b[RANK];
static float g_interval_out_w[ND * RANK];
static float g_interval_out_b[ND];

static float g_norm_w[ND];
static float g_norm_b[ND];

static float g_gru_wih[192 * ND];
static float g_gru_whh[192 * ND];
static float g_gru_bih[192];
static float g_gru_bhh[192];

static float g_presence_w[NUM_DELAYS * ND];
static float g_presence_b_global[NUM_DELAYS];
static float g_presence_b_note[NOTES * NUM_DELAYS];
static float g_cal_bias[NOTES * NUM_DELAYS];

static float g_onset_w[NOTES * ND * NUM_ONSET_DELAYS];
static float g_onset_b[NOTES * NUM_ONSET_DELAYS];

/* Streaming state caches */
static float g_cache0_p2[BANDS * 2];
static float g_cache0_p1[BANDS * 2];
static float g_cache_p2[NUM_SEP * BANDS * CH];
static float g_cache_p1[NUM_SEP * BANDS * CH];
static float g_gru_state[NOTES * ND];

/* Preallocated scratch buffers */
static float g_xnorm[BANDS * 2];
static float g_buf_a[BANDS * CH];
static float g_buf_b[BANDS * CH];
static float g_dw_out[BANDS * CH];
static float g_v_note[NOTES * ND];
static float g_z_note[NOTES * ND];
static float g_gi[192];
static float g_gh[192];

/* Outputs */
static float g_out_pitch[NOTES];
static float g_out_onset[NOTES];
static float g_out_p0[NOTES];
static float g_out_p1[NOTES];
static float g_out_p2[NOTES];

static const int32_t k_dilations[NUM_SEP] = {1, 2, 4, 8, 16, 32, 64};
static const int32_t k_harmonic_bands[NUM_HARMONICS] = {
    -35, 1, 22, 37, 58, 73, 85, 94, 102, 109, 115, 121, 126, 130, 134, 138, 142, 145
};
static const int32_t k_interval_offsets[NUM_OFFSETS] = {
    0, 1, -1, 2, -2, 5, -5, 7, -7, 12, -12, 19, -19, 24, -24
};

/* Pointer exports for JS Float32Array views */
EXPORT uint32_t ptr_features(void) { return (uint32_t)(uintptr_t)g_features; }
EXPORT uint32_t ptr_affine_mean(void) { return (uint32_t)(uintptr_t)g_affine_mean; }
EXPORT uint32_t ptr_affine_inv_std(void) { return (uint32_t)(uintptr_t)g_affine_inv_std; }
EXPORT uint32_t ptr_l0_w(void) { return (uint32_t)(uintptr_t)g_l0_w; }
EXPORT uint32_t ptr_l0_b(void) { return (uint32_t)(uintptr_t)g_l0_b; }
EXPORT uint32_t ptr_dw_w(void) { return (uint32_t)(uintptr_t)g_dw_w; }
EXPORT uint32_t ptr_dw_b(void) { return (uint32_t)(uintptr_t)g_dw_b; }
EXPORT uint32_t ptr_pw_w(void) { return (uint32_t)(uintptr_t)g_pw_w; }
EXPORT uint32_t ptr_pw_b(void) { return (uint32_t)(uintptr_t)g_pw_b; }
EXPORT uint32_t ptr_gather_w(void) { return (uint32_t)(uintptr_t)g_gather_w; }
EXPORT uint32_t ptr_gather_b(void) { return (uint32_t)(uintptr_t)g_gather_b; }
EXPORT uint32_t ptr_note_b(void) { return (uint32_t)(uintptr_t)g_note_b; }
EXPORT uint32_t ptr_interval_w(void) { return (uint32_t)(uintptr_t)g_interval_w; }
EXPORT uint32_t ptr_interval_b(void) { return (uint32_t)(uintptr_t)g_interval_b; }
EXPORT uint32_t ptr_interval_out_w(void) { return (uint32_t)(uintptr_t)g_interval_out_w; }
EXPORT uint32_t ptr_interval_out_b(void) { return (uint32_t)(uintptr_t)g_interval_out_b; }
EXPORT uint32_t ptr_norm_w(void) { return (uint32_t)(uintptr_t)g_norm_w; }
EXPORT uint32_t ptr_norm_b(void) { return (uint32_t)(uintptr_t)g_norm_b; }
EXPORT uint32_t ptr_gru_wih(void) { return (uint32_t)(uintptr_t)g_gru_wih; }
EXPORT uint32_t ptr_gru_whh(void) { return (uint32_t)(uintptr_t)g_gru_whh; }
EXPORT uint32_t ptr_gru_bih(void) { return (uint32_t)(uintptr_t)g_gru_bih; }
EXPORT uint32_t ptr_gru_bhh(void) { return (uint32_t)(uintptr_t)g_gru_bhh; }
EXPORT uint32_t ptr_presence_w(void) { return (uint32_t)(uintptr_t)g_presence_w; }
EXPORT uint32_t ptr_presence_b_global(void) { return (uint32_t)(uintptr_t)g_presence_b_global; }
EXPORT uint32_t ptr_presence_b_note(void) { return (uint32_t)(uintptr_t)g_presence_b_note; }
EXPORT uint32_t ptr_cal_bias(void) { return (uint32_t)(uintptr_t)g_cal_bias; }
EXPORT uint32_t ptr_onset_w(void) { return (uint32_t)(uintptr_t)g_onset_w; }
EXPORT uint32_t ptr_onset_b(void) { return (uint32_t)(uintptr_t)g_onset_b; }

EXPORT uint32_t ptr_out_pitch(void) { return (uint32_t)(uintptr_t)g_out_pitch; }
EXPORT uint32_t ptr_out_onset(void) { return (uint32_t)(uintptr_t)g_out_onset; }
EXPORT uint32_t ptr_out_p0(void) { return (uint32_t)(uintptr_t)g_out_p0; }
EXPORT uint32_t ptr_out_p1(void) { return (uint32_t)(uintptr_t)g_out_p1; }
EXPORT uint32_t ptr_out_p2(void) { return (uint32_t)(uintptr_t)g_out_p2; }

static inline float fast_expf(float x) {
    if (x < -18.0f) return 0.0f;
    if (x > 18.0f) return 65659969.1f;
    /* Range reduction: e^x = 2^k * e^r, r in [-ln2/2, ln2/2] */
    const float inv_ln2 = 1.4426950408889634f;
    const float ln2_hi = 0.693145751953125f;
    const float ln2_lo = 1.428606765330187e-6f;
    float kf = __builtin_floorf(x * inv_ln2 + 0.5f);
    int32_t k = (int32_t)kf;
    float r = (x - kf * ln2_hi) - kf * ln2_lo;
    /* Degree-5 Taylor polynomial on r */
    float p = 1.0f + r * (1.0f + r * (0.5f + r * (0.16666667f + r * (0.041666668f + r * 0.008333334f))));
    /* Multiply by 2^k via IEEE-754 float exponent bits */
    union { uint32_t u; float f; } pow2k;
    pow2k.u = (uint32_t)(k + 127) << 23;
    return p * pow2k.f;
}

static inline float fast_sigmoid(float x) {
    if (x >= 18.0f) return 1.0f;
    if (x <= -18.0f) return 0.0f;
    return 1.0f / (1.0f + fast_expf(-x));
}

static inline float fast_tanhf(float x) {
    if (x >= 9.0f) return 1.0f;
    if (x <= -9.0f) return -1.0f;
    float e2 = fast_expf(-2.0f * (x >= 0.0f ? x : -x));
    float t = (1.0f - e2) / (1.0f + e2);
    return x >= 0.0f ? t : -t;
}

static inline void zero_f32(float* dst, uint32_t n) {
    v128_t z = wasm_f32x4_splat(0.0f);
    uint32_t i = 0;
    for (; i + 4 <= n; i += 4) {
        wasm_v128_store(dst + i, z);
    }
    for (; i < n; i++) dst[i] = 0.0f;
}

static inline void copy_f32(float* dst, const float* src, uint32_t n) {
    uint32_t i = 0;
    for (; i + 4 <= n; i += 4) {
        wasm_v128_store(dst + i, wasm_v128_load(src + i));
    }
    for (; i < n; i++) dst[i] = src[i];
}

static inline float dot64(const float* a, const float* b) {
    v128_t s0 = wasm_f32x4_splat(0.0f);
    v128_t s1 = wasm_f32x4_splat(0.0f);
    for (int i = 0; i < 64; i += 8) {
        s0 = wasm_f32x4_add(s0, wasm_f32x4_mul(wasm_v128_load(a + i), wasm_v128_load(b + i)));
        s1 = wasm_f32x4_add(s1, wasm_f32x4_mul(wasm_v128_load(a + i + 4), wasm_v128_load(b + i + 4)));
    }
    s0 = wasm_f32x4_add(s0, s1);
    return wasm_f32x4_extract_lane(s0, 0) + wasm_f32x4_extract_lane(s0, 1) +
           wasm_f32x4_extract_lane(s0, 2) + wasm_f32x4_extract_lane(s0, 3);
}

static inline float dot24(const float* a, const float* b) {
    v128_t s0 = wasm_f32x4_mul(wasm_v128_load(a), wasm_v128_load(b));
    v128_t s1 = wasm_f32x4_mul(wasm_v128_load(a + 4), wasm_v128_load(b + 4));
    s0 = wasm_f32x4_add(s0, wasm_f32x4_mul(wasm_v128_load(a + 8), wasm_v128_load(b + 8)));
    s1 = wasm_f32x4_add(s1, wasm_f32x4_mul(wasm_v128_load(a + 12), wasm_v128_load(b + 12)));
    s0 = wasm_f32x4_add(s0, wasm_f32x4_mul(wasm_v128_load(a + 16), wasm_v128_load(b + 16)));
    s1 = wasm_f32x4_add(s1, wasm_f32x4_mul(wasm_v128_load(a + 20), wasm_v128_load(b + 20)));
    s0 = wasm_f32x4_add(s0, s1);
    return wasm_f32x4_extract_lane(s0, 0) + wasm_f32x4_extract_lane(s0, 1) +
           wasm_f32x4_extract_lane(s0, 2) + wasm_f32x4_extract_lane(s0, 3);
}

static inline float dot16(const float* a, const float* b) {
    v128_t s0 = wasm_f32x4_mul(wasm_v128_load(a), wasm_v128_load(b));
    v128_t s1 = wasm_f32x4_mul(wasm_v128_load(a + 4), wasm_v128_load(b + 4));
    s0 = wasm_f32x4_add(s0, wasm_f32x4_mul(wasm_v128_load(a + 8), wasm_v128_load(b + 8)));
    s1 = wasm_f32x4_add(s1, wasm_f32x4_mul(wasm_v128_load(a + 12), wasm_v128_load(b + 12)));
    s0 = wasm_f32x4_add(s0, s1);
    return wasm_f32x4_extract_lane(s0, 0) + wasm_f32x4_extract_lane(s0, 1) +
           wasm_f32x4_extract_lane(s0, 2) + wasm_f32x4_extract_lane(s0, 3);
}

EXPORT void reset(void) {
    zero_f32(g_cache0_p2, BANDS * 2);
    zero_f32(g_cache0_p1, BANDS * 2);
    zero_f32(g_cache_p2, NUM_SEP * BANDS * CH);
    zero_f32(g_cache_p1, NUM_SEP * BANDS * CH);
    zero_f32(g_gru_state, NOTES * ND);
}

EXPORT void step(void) {
    /* 1. Affine standardization [2, 300] -> band-major g_xnorm [300, 2] */
    for (int f = 0; f < BANDS; f++) {
        int b = f * 2;
        g_xnorm[b] = (g_features[f] - g_affine_mean[b]) * g_affine_inv_std[b];
        g_xnorm[b + 1] = (g_features[BANDS + f] - g_affine_mean[b + 1]) * g_affine_inv_std[b + 1];
    }

    /* 2. Layer 0: causal Conv2d(2 -> 24, (3, 7), pad=(0, 3)) + ReLU */
    float* h_curr = g_buf_a;
    float* h_next = g_buf_b;
    for (int f = 0; f < BANDS; f++) {
        float* out = h_curr + f * CH;
        for (int oc = 0; oc < CH; oc++) {
            float sum = g_l0_b[oc];
            const float* w_oc = g_l0_w + oc * 42;
            for (int df = 0; df < 7; df++) {
                int sf = f + df - 3;
                if ((unsigned)sf >= (unsigned)BANDS) continue;
                int sb = sf * 2;
                int w0 = df * 2;
                int w1 = w0 + 14;
                int w2 = w1 + 14;
                sum += w_oc[w0] * g_cache0_p2[sb] + w_oc[w0 + 1] * g_cache0_p2[sb + 1]
                     + w_oc[w1] * g_cache0_p1[sb] + w_oc[w1 + 1] * g_cache0_p1[sb + 1]
                     + w_oc[w2] * g_xnorm[sb]     + w_oc[w2 + 1] * g_xnorm[sb + 1];
            }
            out[oc] = sum > 0.0f ? sum : 0.0f;
        }
    }
    copy_f32(g_cache0_p2, g_cache0_p1, BANDS * 2);
    copy_f32(g_cache0_p1, g_xnorm, BANDS * 2);

    /* 3. Layers 1..7: causal Separable(24, dilation) + residual h = h + relu(y) */
    for (int li = 0; li < NUM_SEP; li++) {
        int dil = k_dilations[li];
        float* cp2 = g_cache_p2 + li * (BANDS * CH);
        float* cp1 = g_cache_p1 + li * (BANDS * CH);
        const float* dw_w = g_dw_w + li * (21 * CH);
        const float* dw_b = g_dw_b + li * CH;
        const float* pw_w = g_pw_w + li * (CH * CH);
        const float* pw_b = g_pw_b + li * CH;

        for (int f = 0; f < BANDS; f++) {
            float* dst = g_dw_out + f * CH;
            for (int c = 0; c < CH; c += 4) {
                wasm_v128_store(dst + c, wasm_v128_load(dw_b + c));
            }
            for (int df = 0; df < 7; df++) {
                int sf = f + (df - 3) * dil;
                if ((unsigned)sf >= (unsigned)BANDS) continue;
                int sb = sf * CH;
                const float* w0 = dw_w + df * CH;
                const float* w1 = dw_w + (7 + df) * CH;
                const float* w2 = dw_w + (14 + df) * CH;
                for (int c = 0; c < CH; c += 4) {
                    v128_t acc = wasm_v128_load(dst + c);
                    acc = wasm_f32x4_add(acc, wasm_f32x4_mul(wasm_v128_load(w0 + c), wasm_v128_load(cp2 + sb + c)));
                    acc = wasm_f32x4_add(acc, wasm_f32x4_mul(wasm_v128_load(w1 + c), wasm_v128_load(cp1 + sb + c)));
                    acc = wasm_f32x4_add(acc, wasm_f32x4_mul(wasm_v128_load(w2 + c), wasm_v128_load(h_curr + sb + c)));
                    wasm_v128_store(dst + c, acc);
                }
            }
        }

        /* Pointwise 1x1 + ReLU + residual */
        for (int f = 0; f < BANDS; f++) {
            const float* src = g_dw_out + f * CH;
            const float* skip = h_curr + f * CH;
            float* dst = h_next + f * CH;
            for (int oc = 0; oc < CH; oc++) {
                float sum = pw_b[oc] + dot24(pw_w + oc * CH, src);
                dst[oc] = skip[oc] + (sum > 0.0f ? sum : 0.0f);
            }
        }

        /* Shift cache with pre-residual layer input h_curr */
        copy_f32(cp2, cp1, BANDS * CH);
        copy_f32(cp1, h_curr, BANDS * CH);

        float* tmp = h_curr;
        h_curr = h_next;
        h_next = tmp;
    }

    /* 4. Harmonic gather: [300, 24] -> [88, 64] (SIMD over d=0..63) */
    for (int n = 0; n < NOTES; n++) {
        float* v = g_v_note + n * ND;
        const float* nb = g_note_b + n * ND;
        for (int d = 0; d < ND; d += 4) {
            wasm_v128_store(v + d, wasm_f32x4_add(wasm_v128_load(g_gather_b + d), wasm_v128_load(nb + d)));
        }
        int n_band = 3 * n;
        for (int k = 0; k < NUM_HARMONICS; k++) {
            int band = k_harmonic_bands[k] + n_band;
            if ((unsigned)band >= (unsigned)BANDS) continue;
            const float* u = h_curr + band * CH;
            const float* wk = g_gather_w + k * (CH * ND);
            for (int c = 0; c < CH; c++) {
                float u_val = u[c];
                if (u_val == 0.0f) continue;
                v128_t uv = wasm_f32x4_splat(u_val);
                const float* w = wk + c * ND;
                for (int d = 0; d < ND; d += 4) {
                    v128_t cur = wasm_v128_load(v + d);
                    wasm_v128_store(v + d, wasm_f32x4_add(cur, wasm_f32x4_mul(uv, wasm_v128_load(w + d))));
                }
            }
        }
        v128_t zero = wasm_f32x4_splat(0.0f);
        for (int d = 0; d < ND; d += 4) {
            wasm_v128_store(v + d, wasm_f32x4_max(wasm_v128_load(v + d), zero));
        }
    }

    /* 5. Interval aggregation + residual + LayerNorm(64, eps=1e-5) */
    for (int n = 0; n < NOTES; n++) {
        v128_t m0 = wasm_v128_load(g_interval_b);
        v128_t m1 = wasm_v128_load(g_interval_b + 4);
        v128_t m2 = wasm_v128_load(g_interval_b + 8);
        v128_t m3 = wasm_v128_load(g_interval_b + 12);

        for (int o = 0; o < NUM_OFFSETS; o++) {
            int sn = n + k_interval_offsets[o];
            if ((unsigned)sn >= (unsigned)NOTES) continue;
            const float* vs = g_v_note + sn * ND;
            const float* wo = g_interval_w + o * (ND * RANK);
            for (int d = 0; d < ND; d++) {
                float vv = vs[d];
                if (vv == 0.0f) continue;
                v128_t vvec = wasm_f32x4_splat(vv);
                const float* w = wo + d * RANK;
                m0 = wasm_f32x4_add(m0, wasm_f32x4_mul(vvec, wasm_v128_load(w)));
                m1 = wasm_f32x4_add(m1, wasm_f32x4_mul(vvec, wasm_v128_load(w + 4)));
                m2 = wasm_f32x4_add(m2, wasm_f32x4_mul(vvec, wasm_v128_load(w + 8)));
                m3 = wasm_f32x4_add(m3, wasm_f32x4_mul(vvec, wasm_v128_load(w + 12)));
            }
        }
        v128_t zero = wasm_f32x4_splat(0.0f);
        float m[RANK];
        wasm_v128_store(m, wasm_f32x4_max(m0, zero));
        wasm_v128_store(m + 4, wasm_f32x4_max(m1, zero));
        wasm_v128_store(m + 8, wasm_f32x4_max(m2, zero));
        wasm_v128_store(m + 12, wasm_f32x4_max(m3, zero));

        const float* v = g_v_note + n * ND;
        float* z = g_z_note + n * ND;
        float mean = 0.0f;
        for (int d = 0; d < ND; d++) {
            float val = v[d] + g_interval_out_b[d] + dot16(g_interval_out_w + d * RANK, m);
            z[d] = val;
            mean += val;
        }
        mean *= (1.0f / (float)ND);
        float var_sum = 0.0f;
        for (int d = 0; d < ND; d++) {
            float diff = z[d] - mean;
            var_sum += diff * diff;
        }
        float inv_std = 1.0f / __builtin_sqrtf(var_sum * (1.0f / (float)ND) + 1e-5f);
        for (int d = 0; d < ND; d++) {
            z[d] = (z[d] - mean) * inv_std * g_norm_w[d] + g_norm_b[d];
        }
    }

    /* 6. Shared GRU(64 -> 64) + Presence(d=0,1,2) & Onset(d=1) heads */
    for (int n = 0; n < NOTES; n++) {
        const float* z = g_z_note + n * ND;
        float* h = g_gru_state + n * ND;

        for (int g = 0; g < 192; g++) {
            int row = g * ND;
            g_gi[g] = g_gru_bih[g] + dot64(g_gru_wih + row, z);
            g_gh[g] = g_gru_bhh[g] + dot64(g_gru_whh + row, h);
        }
        for (int d = 0; d < ND; d++) {
            float r = fast_sigmoid(g_gi[d] + g_gh[d]);
            float zg = fast_sigmoid(g_gi[ND + d] + g_gh[ND + d]);
            float ng = fast_tanhf(g_gi[2 * ND + d] + r * g_gh[2 * ND + d]);
            h[d] = (1.0f - zg) * ng + zg * h[d];
        }

        int bo = n * NUM_DELAYS;
        float l0 = g_presence_b_global[0] + g_presence_b_note[bo]     + g_cal_bias[bo]     + dot64(g_presence_w, h);
        float l1 = g_presence_b_global[1] + g_presence_b_note[bo + 1] + g_cal_bias[bo + 1] + dot64(g_presence_w + ND, h);
        float l2 = g_presence_b_global[2] + g_presence_b_note[bo + 2] + g_cal_bias[bo + 2] + dot64(g_presence_w + 2 * ND, h);

        float p0 = fast_sigmoid(l0);
        float p1 = fast_sigmoid(l1);
        float p2 = fast_sigmoid(l2);
        g_out_p0[n] = p0;
        g_out_p1[n] = p1;
        g_out_p2[n] = p2;
        g_out_pitch[n] = 0.4f * p0 + 0.6f * p1;

        const float* ow = g_onset_w + n * (ND * NUM_ONSET_DELAYS);
        float ol = g_onset_b[n * NUM_ONSET_DELAYS];
        for (int d = 0; d < ND; d++) {
            ol += h[d] * ow[d * NUM_ONSET_DELAYS];
        }
        g_out_onset[n] = fast_sigmoid(ol);
    }
}
