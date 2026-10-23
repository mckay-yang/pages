typedef float f4 __attribute__((ext_vector_type(4)));
typedef unsigned int u4 __attribute__((ext_vector_type(4)));
float float_kernel(int n, float seed) {
  f4 a={seed,.2f,.3f,.4f},b={.5f,seed,.7f,.8f},c={.9f,1.f,seed,1.2f},d={1.3f,1.4f,1.5f,seed};
  f4 e={seed,1.6f,1.7f,1.8f},f={1.9f,seed,2.f,2.1f},g={2.2f,2.3f,seed,2.4f},h={2.5f,2.6f,2.7f,seed};
  for(int i=0;i<n;i++) {
    a=a*.99991f+(f4){.00011f,.00012f,.00013f,.00014f};
    b=b*.99989f+(f4){.00015f,.00016f,.00017f,.00018f};
    c=c*.99987f+(f4){.00019f,.00020f,.00021f,.00022f};
    d=d*.99985f+(f4){.00023f,.00024f,.00025f,.00026f};
    e=e*.99983f+(f4){.00027f,.00028f,.00029f,.00030f};
    f=f*.99981f+(f4){.00031f,.00032f,.00033f,.00034f};
    g=g*.99979f+(f4){.00035f,.00036f,.00037f,.00038f};
    h=h*.99977f+(f4){.00039f,.00040f,.00041f,.00042f};
  }
  f4 x=a+b+c+d+e+f+g+h;return x[0]+x[1]+x[2]+x[3];
}
unsigned int integer_kernel(int n,unsigned int seed) {
  u4 a={seed,2,3,4},b={5,seed,7,8},c={9,10,seed,12},d={13,14,15,seed};
  for(int i=0;i<n;i++) {
    a=(a^(a>>16))*(u4){1664525,22695477,1103515245,214013}+(u4){1013904223,1,12345,2531011};
    b=(b^(b>>15))*(u4){22695477,1103515245,214013,1664525}+(u4){1,12345,2531011,1013904223};
    c=(c^(c>>14))*(u4){1103515245,214013,1664525,22695477}+(u4){12345,2531011,1013904223,1};
    d=(d^(d>>13))*(u4){214013,1664525,22695477,1103515245}+(u4){2531011,1013904223,1,12345};
  }
  u4 x=a^b^c^d;return x[0]^x[1]^x[2]^x[3];
}

// Square a row-major 128x128 matrix. A 4x8 tile reuses each vector load
// across four rows and keeps eight independent accumulators in registers.
void matrix_kernel(const float *restrict input, f4 *restrict output) {
  const f4 *vectors = (const f4 *)input;
  for (int row = 0; row < 128; row += 4) {
    for (int col = 0; col < 32; col += 2) {
      f4 a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0;
      for (int k = 0; k < 128; k++) {
        const float *p = input + row * 128 + k;
        f4 lo = vectors[k * 32 + col];
        f4 hi = vectors[k * 32 + col + 1];
        a += p[0] * lo;   b += p[0] * hi;
        c += p[128] * lo; d += p[128] * hi;
        e += p[256] * lo; f += p[256] * hi;
        g += p[384] * lo; h += p[384] * hi;
      }
      f4 *out = output + row * 32 + col;
      out[0] = a;  out[1] = b;
      out[32] = c; out[33] = d;
      out[64] = e; out[65] = f;
      out[96] = g; out[97] = h;
    }
  }
}
