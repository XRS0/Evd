package main

import (
	"log"

	"evd/internal/server"
)

func main() {
	log.Fatal(server.Run())
}
