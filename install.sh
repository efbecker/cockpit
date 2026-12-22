#!/bin/sh
# SPDX-License-Identifier: LGPL-2.1-or-later
#
# Install or upgrade Cockpit from this repository on Debian 13 or later:
#
#   curl -fsSL https://raw.githubusercontent.com/efbecker/cockpit/main/install.sh | sudo sh
#
# Options (after `sh -s --`):
#   --no-machines   don't install the "Virtual machines" page and libvirt
#
# Environment:
#   COCKPIT_RELEASE   install this release tag instead of the latest one

set -eu

REPO=efbecker/cockpit
MIN_DEBIAN=13

info() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

check_system() {
    [ "$(id -u)" = 0 ] || die "this must run as root, for example through sudo"

    [ -r /etc/os-release ] || die "cannot identify this system: /etc/os-release is missing"
    os_id="$(. /etc/os-release; echo "${ID:-}")"
    os_version="$(. /etc/os-release; echo "${VERSION_ID:-}")"
    os_name="$(. /etc/os-release; echo "${PRETTY_NAME:-unknown}")"

    [ "$os_id" = debian ] || die "this needs Debian $MIN_DEBIAN or later, but this is $os_name"
    # testing and unstable have no VERSION_ID
    if [ -n "$os_version" ] && [ "${os_version%%.*}" -lt "$MIN_DEBIAN" ]; then
        die "this needs Debian $MIN_DEBIAN or later, but this is $os_name"
    fi

    arch="$(dpkg --print-architecture)"
    case "$arch" in
        amd64|arm64) ;;
        *) die "there are no packages for the $arch architecture, only for amd64 and arm64" ;;
    esac

    for tool in curl tar sha256sum; do
        command -v "$tool" >/dev/null || die "$tool is not installed"
    done
}

is_installed() {
    [ "$(dpkg-query -W -f '${db:Status-Status}' "$1" 2>/dev/null)" = installed ]
}

download() {
    if [ -n "${COCKPIT_RELEASE:-}" ]; then
        url="https://github.com/$REPO/releases/download/$COCKPIT_RELEASE"
    else
        url="https://github.com/$REPO/releases/latest/download"
    fi
    bundle="cockpit-debian-$arch.tar"

    info "Downloading Cockpit for $os_name ($arch)"
    curl -fsSL --retry 3 -o "$tmpdir/SHA256SUMS" "$url/SHA256SUMS" ||
        die "could not download $url/SHA256SUMS"
    curl -fL --retry 3 --progress-bar -o "$tmpdir/$bundle" "$url/$bundle" ||
        die "could not download $url/$bundle"

    (cd "$tmpdir" && grep " $bundle\$" SHA256SUMS | sha256sum --check --quiet --strict) ||
        die "the checksum of $bundle does not match; please try again"

    mkdir "$tmpdir/debs"
    tar -C "$tmpdir/debs" -xf "$tmpdir/$bundle"
}

# By default, a newly installed NetworkManager runs DHCP on each network card that it has no
# configuration for. That can disrupt a server whose network is set up in some other way.
preserve_network() {
    mkdir -p /etc/NetworkManager/conf.d
    cat > /etc/NetworkManager/conf.d/cockpit-no-auto-default.conf <<EOF
# Written by Cockpit's install.sh: only activate interfaces that were set up explicitly
[main]
no-auto-default=*
EOF
}

install_packages() {
    packages="cockpit cockpit-bridge cockpit-networkmanager cockpit-packagekit cockpit-storaged cockpit-system cockpit-ws"
    [ -z "$machines" ] || packages="$packages cockpit-machines"

    # Everything that is already installed has to be upgraded in step
    for package in cockpit-doc cockpit-machines cockpit-sosreport; do
        case " $packages " in
            *" $package "*) ;;
            *) ! is_installed "$package" || packages="$packages $package" ;;
        esac
    done

    set --
    for package in $packages; do
        set -- "$@" "$tmpdir/debs/${package}"_*.deb
        eval "[ -e \"\${$#}\" ]" || die "the release has no $package package"
    done

    is_installed network-manager || preserve_network

    info "Installing: $packages"
    # stdin is this script when it is piped into sh, keep apt from reading it
    export DEBIAN_FRONTEND=noninteractive
    apt-get update </dev/null
    apt-get install -y \
        -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
        "$@" </dev/null
}

start_services() {
    if [ ! -d /run/systemd/system ]; then
        warn "systemd is not running, Cockpit was installed but not started"
        return
    fi
    systemctl enable --now cockpit.socket
    # an upgrade leaves the old web server running
    systemctl try-restart cockpit.service
    ! is_installed cockpit-machines || start_libvirt
}

start_libvirt() {
    # The D-Bus policy of libvirt-dbus refers to a user that its package only creates after D-Bus
    # has read the policy. Without reading it again, the "Virtual machines" page claims that
    # libvirt is not active until the next reboot.
    systemctl reload dbus.service || warn "could not reload the D-Bus configuration"

    # leave hosts alone that were set up with libvirt's modular daemons
    if ! systemctl is-enabled --quiet virtqemud.socket 2>/dev/null &&
       ! systemctl is-enabled --quiet virtqemud.service 2>/dev/null; then
        systemctl enable --now libvirtd.service || warn "could not start libvirtd.service"
    fi

    # this is how the page talks to libvirt
    busctl --timeout=30 get-property org.libvirt /org/libvirt/QEMU org.libvirt.Connect LibVersion >/dev/null ||
        warn "libvirt does not respond, the \"Virtual machines\" page will not work; check: systemctl status libvirtd"
}

show_result() {
    version="$(dpkg-query -W -f '${Version}' cockpit)"
    address="$(hostname -I 2>/dev/null | cut -d' ' -f1)"
    case "$address" in
        "") address="$(hostname)" ;;
        *:*) address="[$address]" ;;
    esac

    echo
    info "Cockpit $version is installed: https://$address:9090"
    if grep -qs '^[[:space:]]*root[[:space:]]*$' /etc/cockpit/disallowed-users; then
        echo "    Log in with a regular user that can use sudo. To allow root, remove it from"
        echo "    /etc/cockpit/disallowed-users."
    fi
}

main() {
    machines=1
    while [ $# -gt 0 ]; do
        case "$1" in
            --no-machines) machines= ;;
            *) die "unknown option: $1" ;;
        esac
        shift
    done

    check_system

    tmpdir="$(mktemp -d)"
    trap 'rm -rf "$tmpdir"' EXIT
    trap 'exit 1' INT TERM HUP
    chmod 755 "$tmpdir"  # apt reads the packages as an unprivileged user

    download
    install_packages
    start_services
    show_result
}

# Only start once the whole script has arrived
main "$@"
