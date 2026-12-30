module github.com/seaweedfs/seaweedfs

go 1.26.0

// replace github.com/seaweedfs/raft => /Users/chrislu/go/src/github.com/seaweedfs/raft

// tyler-smith/go-bip39 was deleted from GitHub, so `go mod download` fails for
// anyone resolving it directly (GOPROXY=direct). It only reaches us transitively
// through rclone's internxt backend, which calls IsMnemonicValid and NewSeed.
// cosmos/go-bip39 is a maintained, API-compatible fork.
replace github.com/tyler-smith/go-bip39 => github.com/cosmos/go-bip39 v1.0.0

// The optional query parser requires v1. The ./weed binary uses only v2.
// Keep transitive requirements from selecting the unpatched v1 runtime.
exclude github.com/grpc-ecosystem/grpc-gateway v1.16.0
