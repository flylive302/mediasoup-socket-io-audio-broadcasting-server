mock_provider "aws" {}

variables {
  region                 = "ap-south-1"
  project_name           = "flylive-audio"
  environment            = "production"
  ssh_public_key_path    = "./tests/fixtures/id_ed25519.pub"
  instance_profile_name  = "mock-profile"
  msab_security_group_id = "sg-mock"
  public_subnet_ids      = ["subnet-mock-a", "subnet-mock-b"]
  target_group_arn       = "arn:aws:elasticloadbalancing:ap-south-1:111111111111:targetgroup/mock/abc"
  ecr_repo_url           = "111111111111.dkr.ecr.ap-south-1.amazonaws.com/flylive-audio/msab"
  redis_host             = "mock-redis"
  redis_cache_host       = "mock-redis-cache"
  image_tag              = "sha-deadbeef"

  alarm_notification_topic_arn = "arn:aws:sns:ap-south-1:111111111111:mock-alerts"
}

run "defaults_render_the_flag_off_and_plan_no_traffic_alarm" {
  command = plan

  module {
    source = "./modules/autoscaling"
  }

  assert {
    condition     = strcontains(output.user_data_rendered, "\nLIVESTREAM_VIDEO_ENABLED=false\n")
    error_message = "By default the instance env must carry LIVESTREAM_VIDEO_ENABLED=false"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.network_out_daily) == 0
    error_message = "By default no NetworkOut alarm may be planned"
  }
}

run "flag_true_reaches_the_instance_env" {
  command = plan

  module {
    source = "./modules/autoscaling"
  }

  variables {
    livestream_video_enabled = true
  }

  assert {
    condition     = strcontains(output.user_data_rendered, "\nLIVESTREAM_VIDEO_ENABLED=true\n")
    error_message = "livestream_video_enabled = true must render LIVESTREAM_VIDEO_ENABLED=true"
  }
}

run "threshold_plans_one_daily_traffic_alarm_to_the_alerts_topic" {
  command = plan

  module {
    source = "./modules/autoscaling"
  }

  variables {
    network_out_alarm_bytes_per_day = 5000000000000
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.network_out_daily) == 1
    error_message = "A set threshold must plan exactly one NetworkOut alarm for the fleet"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.network_out_daily[0].threshold == var.network_out_alarm_bytes_per_day
    error_message = "The alarm threshold must equal network_out_alarm_bytes_per_day"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.network_out_daily[0].alarm_actions == toset([var.alarm_notification_topic_arn])
    error_message = "The alarm must notify the alerts topic, and only that"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.network_out_daily[0].alarm_name == "flylive-audio-production-network-out-daily"
    error_message = "The alarm name must carry the project and environment prefix"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.network_out_daily[0].namespace == "AWS/EC2" &&
      aws_cloudwatch_metric_alarm.network_out_daily[0].metric_name == "NetworkOut" &&
      aws_cloudwatch_metric_alarm.network_out_daily[0].statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.network_out_daily[0].comparison_operator == "GreaterThanThreshold" &&
      keys(aws_cloudwatch_metric_alarm.network_out_daily[0].dimensions) == tolist(["AutoScalingGroupName"])
    )
    error_message = "The alarm must watch the fleet's summed AWS/EC2 NetworkOut, by Auto Scaling group"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.network_out_daily[0].period == 86400 &&
      aws_cloudwatch_metric_alarm.network_out_daily[0].evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.network_out_daily[0].datapoints_to_alarm == 1
    )
    error_message = "The alarm must judge one datapoint of one day"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.network_out_daily[0].treat_missing_data == "notBreaching"
    error_message = "A region with no fleet must not ring"
  }
}
