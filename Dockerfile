# RallyVox 服务端镜像:零 npm 依赖,支持 amd64 / arm64

# 构建阶段:编译音频转发服务(Rust,静态链接 musl)。只复制 sfu/,改 JS 不会让这一层重新编译
# 编译器跑在构建机自己的架构上($BUILDPLATFORM),交叉编译出目标架构的程序,不在 QEMU 模拟器里跑 rustc
FROM --platform=$BUILDPLATFORM rust:1-alpine AS sfu-builder
ARG TARGETARCH
RUN apk add --no-cache musl-dev
# 目标架构与构建机相同:照旧用镜像自带的 gcc。不同:依赖里的 aws-lc-sys 带 C 与汇编代码,除了 Rust 目标还要 C 交叉编译器——
# clang + 装在 /sysroot 里的目标架构 musl 头文件,链接用 rust-lld(只对目标架构设置;架构相同时它会被用到过程宏上而链接失败)
RUN case "$TARGETARCH" in \
      amd64) arch=x86_64 ;; \
      arm64) arch=aarch64 ;; \
      *) echo "不支持的目标架构:$TARGETARCH(只支持 amd64 / arm64)" >&2; exit 1 ;; \
    esac \
    && target="$arch-unknown-linux-musl" && echo "export CARGO_BUILD_TARGET=$target" > /cross.env \
    && if [ "$arch" != "$(apk --print-arch)" ]; then \
         lower="$(echo "$target" | tr - _)" && upper="$(echo "$lower" | tr a-z A-Z)" \
         && apk add --no-cache clang llvm \
         && apk add --no-cache --root /sysroot --arch "$arch" --initdb --keys-dir "/usr/share/apk/keys/$arch" --repositories-file /etc/apk/repositories musl-dev \
         && rustup target add "$target" \
         && printf '%s\n' "export CC_$lower=clang" "export AR_$lower=llvm-ar" \
            "export CFLAGS_$lower='--target=$arch-alpine-linux-musl --sysroot=/sysroot'" "export CARGO_TARGET_${upper}_LINKER=rust-lld" >> /cross.env; \
       fi
WORKDIR /build/sfu
COPY sfu/Cargo.toml sfu/Cargo.lock ./
# 先用占位的 main.rs 把全部第三方依赖编好,单独成一层:之后只改 sfu/src 不会重编依赖
RUN . /cross.env && mkdir src && echo 'fn main() {}' > src/main.rs \
    && cargo build --release --locked --bin rallyvox-sfu
COPY sfu/src ./src
# 复制进来的源码时间戳可能早于占位文件的编译产物,touch 一下保证真实源码一定被重新编译
RUN . /cross.env && touch src/main.rs \
    && cargo build --release --locked --bin rallyvox-sfu \
    && cp "target/$CARGO_BUILD_TARGET/release/rallyvox-sfu" /build/rallyvox-sfu

FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=7419 \
    TMPDIR=/app/data \
    DATA_FILE=/app/data/guild.json

COPY package.json server.mjs store.mjs LICENSE NOTICE TRADEMARK.md THIRD_PARTY_LICENSES.txt ./
COPY server ./server
COPY public ./public
COPY plugins ./plugins
# 转发服务只是随镜像带上;在 .env 里设 SFU_BIN=/usr/local/bin/rallyvox-sfu 与 SFU_PUBLIC_IP 才启用
COPY --from=sfu-builder /build/rallyvox-sfu /usr/local/bin/rallyvox-sfu
RUN chmod a+rx /usr/local/bin/rallyvox-sfu && chmod -R a-w /app && mkdir -m 700 data && chown node:node data

ARG BUILD_SHA=dev
ARG BUILD_TIME=
ENV RALLYVOX_BUILD_SHA=$BUILD_SHA \
    RALLYVOX_BUILD_TIME=$BUILD_TIME

# 以非 root 用户运行
USER node
EXPOSE 7419/tcp 3479-3486/udp 3479-3486/tcp
VOLUME ["/app/data"]

# 健康检查:接口可访问即视为正常
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:7419/api/state >/dev/null || exit 1

CMD ["node", "--disable-warning=ExperimentalWarning", "server.mjs"]
