terraform {
  backend "s3" {
    bucket         = "scoopdope-tfstate"
    key            = "prod/terraform.tfstate"
    region         = "us-east-1"
    encrypt        = true
    dynamodb_table = "scoopdope-tfstate-lock"
  }
}
