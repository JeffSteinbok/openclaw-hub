#!/usr/bin/env bash
set -euo pipefail
umask 077

die() {
  echo "$1" >&2
  exit 1
}

: "${HA_SMB_HOST:?Set HA_SMB_HOST}"
: "${HA_SMB_AUTH_FILE:?Set HA_SMB_AUTH_FILE to a private Samba credentials file}"
: "${HA_SMB_CONFIG_SHARE:=config}"
[[ -f $HA_SMB_AUTH_FILE && -r $HA_SMB_AUTH_FILE ]] || die "Cannot read credentials file"
share="//$HA_SMB_HOST/$HA_SMB_CONFIG_SHARE"

# smbclient parses -c as its own command language. Only accept simple paths.
check_path() {
  [[ $1 =~ ^[a-zA-Z0-9_./-]+$ && $1 != - && /$1/ != */../* ]] ||
    die "Unsupported path"
}

remote_path() {
  check_path "$1"
  [[ $1 != /* ]] || die "Use a share-relative path"
  remote=${1//\//\\}
}

case "${1:-}" in
  ls)
    (( $# <= 2 )) || die "Usage: ha-smb.sh ls [remote-directory]"
    remote_path "${2-.}"
    exec smbclient "$share" -A "$HA_SMB_AUTH_FILE" -D "$remote" -c ls
    ;;
  read)
    (( $# == 3 )) || die "Usage: ha-smb.sh read remote-file local-file"
    remote_path "$2"
    check_path "$3"
    [[ ! -e $3 && ! -L $3 ]] || die "Choose a new local file"
    command="get $remote $3"
    ;;
  write)
    (( $# == 3 )) || die "Usage: ha-smb.sh write local-file remote-file"
    check_path "$2"
    [[ -f $2 && -r $2 ]] || die "Cannot read local file"
    remote_path "$3"
    command="put $2 $remote"
    ;;
  *) die "Expected ls, read or write" ;;
esac

exec smbclient "$share" -A "$HA_SMB_AUTH_FILE" -c "$command"
