//go:build legacy

// Compatibility with go run -tags legacy . and go run main.go.
package main

import (
	"log"

	"evd/internal/server"
)

func main() {
	log.Fatal(server.Run())
}
